import { mkdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDiskSpace } from './adapters/disk.ts';
import { createFfmpegRunner } from './adapters/ffmpeg.ts';
import { createEncoderRegistry, detectVideoEncoders } from './adapters/video-encoders.ts';
import { createFfprobe } from './adapters/ffprobe.ts';
import { fileOps } from './adapters/files.ts';
import { acquireInstanceLock, InstanceLockError } from './adapters/instance-lock.ts';
import { killProcessTree, runCommand, runStreaming } from './adapters/process.ts';
import { createProcessLister } from './adapters/process-list.ts';
import { createToolVersionReader } from './adapters/tool-version.ts';
import { createUrlGuard } from './adapters/url-guard.ts';
import { createYtdlp } from './adapters/ytdlp.ts';
import { buildApp } from './app.ts';
import { ConfigError, loadConfig, resolveEnvFilePath } from './config/env.ts';
import { openDatabase } from './db/connection.ts';
import { createJobsRepository } from './db/jobs-repository.ts';
import { migrate } from './db/migrate.ts';
import { migrations } from './db/migrations.ts';
import { createJobEventBus } from './jobs/event-bus.ts';
import { createJobQueue } from './jobs/queue.ts';
import { recoverOnStartup } from './jobs/recovery.ts';
import { createLogger } from './logger.ts';
import { createRecordingsRepository } from './db/recordings-repository.ts';
import { createSessionsRepository } from './db/sessions-repository.ts';
import { createUsersRepository } from './db/users-repository.ts';
import { createAuthService } from './modules/auth/auth-service.ts';
import { createLoginLimiter } from './modules/auth/login-limiter.ts';
import { createUsersService } from './modules/auth/users-service.ts';
import { createPasswordReset } from './modules/auth/password-reset.ts';
import { createPasswordResetsRepository } from './db/password-resets-repository.ts';
import { createCompressionRunner } from './modules/compression/compression-runner.ts';
import { createCompressionService } from './modules/compression/compression-service.ts';
import { createEditRunner } from './modules/edit/edit-runner.ts';
import { createEditService } from './modules/edit/edit-service.ts';
import { createConversionRunner } from './modules/conversion/conversion-runner.ts';
import { createConversionService } from './modules/conversion/conversion-service.ts';
import { createUploadService } from './modules/conversion/upload-service.ts';
import { createDownloadRunner } from './modules/download/download-runner.ts';
import { createDownloadService } from './modules/download/download-service.ts';
import { createFollowUps } from './modules/download/follow-up.ts';
import { createHostResolver } from './adapters/host-resolver.ts';
import { createSmtpMailer } from './adapters/mailer.ts';
import { createMailService } from './modules/notifications/mail-service.ts';
import { createJobNotice } from './modules/notifications/job-notice.ts';
import { createNoticeBatchService } from './modules/notifications/notice-batches.ts';
import { createNoticeBatchesRepository } from './db/notice-batches-repository.ts';
import { createJobFiles } from './modules/files/job-files.ts';
import { createHistoryService } from './modules/history/history-service.ts';
import { createHealthService } from './modules/health/health-service.ts';
import { createRecordingRunner } from './modules/recording/recording-runner.ts';
import { createRecordingService } from './modules/recording/recording-service.ts';
import { createScheduleService } from './modules/recording/schedule-service.ts';
import { createRecordingSchedulesRepository } from './db/recording-schedules-repository.ts';
import { createRecordingNotifier } from './modules/notifications/recording-notice.ts';
import { createRetentionService } from './modules/retention/retention-service.ts';
import { createSelftestRunner } from './modules/selftest/selftest-runner.ts';
import packageJson from '../package.json' with { type: 'json' };

// main.ts vive en apps/server/src (dev) o apps/server/dist (build): en ambos
// casos la raíz del repo está tres niveles arriba.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

async function main(): Promise<void> {
  const config = loadConfig(resolveEnvFilePath(repoRoot));
  const storage = {
    tempDir: path.join(config.paths.storage, 'tmp'),
    filesDir: path.join(config.paths.storage, 'files'),
    // Crudos de grabaciones en curso. No van en tmp: tmp se vacía al arrancar, y
    // una grabación tiene que sobrevivir a un reinicio (se procesa lo que llegó).
    recordingsDir: path.join(config.paths.storage, 'recordings'),
    // Papelera del historial (D-115). Aparte de files/: la retención limpia ahí lo que no usa ningún job.
    trashDir: path.join(config.paths.storage, 'trash'),
  };
  // Cachés de yt-dlp y Deno dentro de DATA_DIR: la cuenta del servicio no tiene perfil normal (D-012).
  const caches = {
    ytdlp: path.join(config.paths.data, 'cache', 'yt-dlp'),
    deno: path.join(config.paths.data, 'cache', 'deno'),
  };
  for (const dir of [
    ...Object.values(config.paths),
    ...Object.values(storage),
    ...Object.values(caches),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  const logger = createLogger(config);
  logger.info(
    { paths: config.paths, tools: config.tools, nodeEnv: config.nodeEnv },
    'Iniciando STI-Catcher',
  );

  // Una sola instancia por DATA_DIR, antes de tocar procesos o la base (D-033).
  const listProcesses = createProcessLister(runCommand);
  const lock = await acquireInstanceLock({
    lockPath: path.join(config.paths.data, 'sti-catcher.pid'),
    selfPid: process.pid,
    isOtherInstance: async (pid) => {
      try {
        const proc = (await listProcesses()).find((p) => p.pid === pid);
        return (
          proc !== undefined && path.basename(proc.executablePath).toLowerCase() === 'node.exe'
        );
      } catch {
        // Sin lista de procesos, alcanza con saber si el PID existe (conservador).
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      }
    },
  });

  const db = openDatabase(path.join(config.paths.data, 'sti-catcher.db'));
  const applied = migrate(db, migrations);
  if (applied.length > 0) {
    logger.info(
      { migrations: applied.map((m) => `${String(m.version)}-${m.name}`) },
      'Migraciones aplicadas',
    );
  }
  const repo = createJobsRepository(db);
  const users = createUsersRepository(db);
  // Login obligatorio (D-104). Sin cuentas nadie puede entrar: se avisa cómo crear la primera.
  const sessions = createSessionsRepository(db);
  const loginLimiter = createLoginLimiter();
  const auth = createAuthService({ users, sessions, limiter: loginLimiter, logger });
  const usersService = createUsersService({
    users,
    sessions,
    auth,
    limiter: loginLimiter,
    logger,
  });
  if (users.countAdmins() === 0) {
    logger.warn(
      'No hay ninguna cuenta de administrador: creala en el servidor con «npm run user:create-admin».',
    );
  }

  const recovery = await recoverOnStartup({
    repo,
    listProcesses,
    killProcessTree,
    files: fileOps,
    binDir: config.paths.bin,
    tempDir: storage.tempDir,
    selfPid: process.pid,
    now: () => new Date(),
    logger,
  });

  const bus = createJobEventBus((error) => {
    logger.warn({ err: error }, 'Error en un suscriptor de eventos');
  });
  const runFfmpeg = createFfmpegRunner(
    runStreaming,
    config.tools.ffmpeg,
    config.limits.ffmpegThreads,
  );
  const ffprobe = createFfprobe(runCommand, config.tools.ffprobe);
  // GPU o CPU para comprimir (D-108): se prueba en segundo plano al arrancar.
  const encoderDetection = detectVideoEncoders(runCommand, config.tools.ffmpeg, logger);
  void encoderDetection.then((encoders) => {
    logger.info({ encoders }, 'Encoders de video para comprimir');
  });
  const encoders = createEncoderRegistry(encoderDetection);
  const checkUrl = createUrlGuard({ enabled: config.download.blockPrivateUrls });
  const ytdlp = createYtdlp({
    runCommand,
    runStreaming,
    ytdlpPath: config.tools.ytdlp,
    ffmpegPath: config.tools.ffmpeg,
    base: {
      extractors: config.download.ytdlpExtractors,
      denoPath: config.tools.deno,
      cacheDir: caches.ytdlp,
    },
    denoDir: caches.deno,
  });
  const queue = createJobQueue({
    repo,
    bus,
    runners: {
      selftest: createSelftestRunner({ runFfmpeg, files: fileOps }),
      download: createDownloadRunner({ ytdlp, runFfmpeg, ffprobe, files: fileOps, checkUrl }),
      conversion: createConversionRunner({
        getJob: (id) => repo.get(id),
        storageDir: config.paths.storage,
        filesDir: storage.filesDir,
        ffprobe,
        runFfmpeg,
      }),
      compression: createCompressionRunner({
        getJob: (id) => repo.get(id),
        storageDir: config.paths.storage,
        filesDir: storage.filesDir,
        ffprobe,
        runFfmpeg,
        encoders,
        fileSize: fileOps.fileSize,
        logger,
      }),
      edit: createEditRunner({
        getJob: (id) => repo.get(id),
        storageDir: config.paths.storage,
        filesDir: storage.filesDir,
        ffprobe,
        runFfmpeg,
        writeTextFile: (filePath, content) => writeFile(filePath, content, 'utf8'),
      }),
      recording: createRecordingRunner({
        recordingsDir: storage.recordingsDir,
        ffprobe,
        runFfmpeg,
        removeFile: fileOps.removeFile,
      }),
    },
    files: fileOps,
    paths: storage,
    maxConcurrent: config.limits.maxConcurrentJobs,
    // Una compresión a la vez (D-108): es lo que más CPU usa, y la PC es compartida.
    // Recortar recodifica igual: también de a uno (D-114).
    maxConcurrentByType: { compression: 1, edit: 1 },
    minFreeDiskBytes: config.limits.minFreeDiskBytes,
    readFreeDiskBytes: async () => (await readDiskSpace(config.paths.storage)).freeBytes,
    // La conversión encadenada necesita el servicio de conversión, que necesita la cola.
    onDone: async (record) => {
      await followUps(record);
    },
    // Aviso por mail al terminar o fallar (D-104), a las cuentas elegidas.
    onFinished: (record) => {
      notifyJob?.(record);
    },
    resolveHost: createHostResolver(),
    logger,
  });

  const health = createHealthService({
    appVersion: packageJson.version,
    toolPaths: {
      'yt-dlp': config.tools.ytdlp,
      ffmpeg: config.tools.ffmpeg,
      ffprobe: config.tools.ffprobe,
      deno: config.tools.deno,
    },
    storageDir: config.paths.storage,
    minFreeDiskBytes: config.limits.minFreeDiskBytes,
    readToolVersion: createToolVersionReader(runCommand),
    readDiskSpace,
    getJobCounts: () => queue.counts(),
    getEncoders: () => encoders.peek(),
  });

  const download = createDownloadService({
    ytdlp,
    checkUrl,
    enqueue: (input) => queue.enqueue(input),
    logger,
  });
  const jobFiles = createJobFiles({
    getJob: (id) => repo.get(id),
    storageDir: config.paths.storage,
    filesDir: storage.filesDir,
    onMissing: (id) => queue.expire(id),
  });
  const history = createHistoryService({
    repo,
    queue,
    storageDir: config.paths.storage,
    filesDir: storage.filesDir,
    trashDir: storage.trashDir,
    trashDays: config.limits.trashDays,
    removeFile: fileOps.removeFile,
    moveFile: fileOps.moveFile,
    logger,
    userNames: (ids) => users.namesByIds(ids),
  });
  const gifLimits = {
    ...config.gif,
    defaultFps: Math.min(10, config.gif.maxFps),
    defaultWidth: Math.min(480, config.gif.maxWidth),
  };
  const conversion = createConversionService({
    getJob: (id) => repo.get(id),
    storageDir: config.paths.storage,
    filesDir: storage.filesDir,
    ffprobe,
    queue,
    gifLimits,
  });
  const compression = createCompressionService({
    getJob: (id) => repo.get(id),
    storageDir: config.paths.storage,
    filesDir: storage.filesDir,
    ffprobe,
    encoders,
    queue,
  });
  const followUps = createFollowUps({ conversion, compression, queue, repo, logger });
  // Aviso por mail al terminar una grabación (D-099). Sin SMTP o sin MAIL_TO, nada.
  const sendMail = config.mail ? createSmtpMailer(config.mail) : null;
  // Recuperar la contraseña por mail (D-104): hace falta SMTP y PUBLIC_URL.
  const passwordReset = createPasswordReset({
    users,
    sessions,
    resets: createPasswordResetsRepository(db),
    send: sendMail,
    publicUrl: config.publicUrl,
    limiter: loginLimiter,
    logger,
  });
  if (sendMail !== null && config.publicUrl === null) {
    logger.warn(
      'Falta PUBLIC_URL en el .env: no se puede recuperar la contraseña por mail (solo con una provisoria del administrador).',
    );
  }
  const mail = createMailService({ send: sendMail, from: config.mail?.from ?? null });
  // Aviso agrupado (D-105): un pedido de varios trabajos avisa con un solo mail.
  const noticeBatchesRepo = createNoticeBatchesRepository(db);
  const notifyJob = sendMail
    ? createJobNotice({
        send: sendMail,
        recipients: (ids) =>
          users.activeByIds(ids).map((user) => ({ email: user.email, name: user.name })),
        userName: (id) => users.get(id)?.name ?? null,
        publicUrl: config.publicUrl,
        logger,
        batches: { ...noticeBatchesRepo, members: (id) => repo.listByNoticeBatch(id) },
      })
    : null;
  const noticeBatches = createNoticeBatchService({
    repo: noticeBatchesRepo,
    onClosed: (id) => notifyJob?.evaluateBatch(id),
  });
  const edit = createEditService({
    getJob: (id) => repo.get(id),
    storageDir: config.paths.storage,
    filesDir: storage.filesDir,
    ffprobe,
    queue,
    noticeBatches,
  });
  if (config.mail) {
    logger.info(
      { host: config.mail.host, port: config.mail.port },
      'Avisos por mail activos (a las cuentas que elige quien pide cada trabajo)',
    );
  }
  if (config.mailToIgnored) {
    logger.warn(
      'MAIL_TO ya no se usa: los avisos van a las cuentas que cada uno elige. Podés borrarlo del .env.',
    );
  }
  const upload = createUploadService({
    tempDir: storage.tempDir,
    filesDir: storage.filesDir,
    maxUploadBytes: config.limits.maxUploadBytes,
    minFreeDiskBytes: config.limits.minFreeDiskBytes,
    readFreeDiskBytes: async () => (await readDiskSpace(config.paths.storage)).freeBytes,
    ffprobe,
    files: fileOps,
    queue,
  });
  const conversionOptions = { gif: gifLimits, maxUploadBytes: config.limits.maxUploadBytes };
  // Grabación programada (D-109): avisa al empezar y si a la hora no empezó.
  const recordingNotifier = createRecordingNotifier(notifyJob);
  const recordingSchedules = createScheduleService({
    repo: createRecordingSchedulesRepository(db),
    notifier: recordingNotifier,
    logger,
  });
  const recordings = createRecordingService({
    repo: createRecordingsRepository(db),
    recordingsDir: storage.recordingsDir,
    minFreeDiskBytes: config.limits.minFreeDiskBytes,
    readFreeDiskBytes: async () => (await readDiskSpace(config.paths.storage)).freeBytes,
    queue,
    idleMinutes: config.recording.idleMinutes,
    logger,
    onStarted: (start) => {
      recordingSchedules.recordingStarted(start);
    },
    onEmpty: (session) => {
      recordingNotifier.empty(session);
    },
  });

  const retention = createRetentionService({
    retentionDays: config.limits.retentionDays,
    repo,
    expire: (id) => queue.expire(id),
    storageDir: config.paths.storage,
    filesDir: storage.filesDir,
    recordingsDir: storage.recordingsDir,
    trash: {
      days: config.limits.trashDays,
      dir: storage.trashDir,
      purgeExpired: () => history.purgeExpiredTrash(),
    },
    logger,
  });

  const app = await buildApp({
    logger,
    services: {
      health,
      jobs: queue,
      events: bus,
      download,
      jobFiles,
      history,
      conversion,
      compression,
      edit,
      upload,
      conversionOptions,
      recordings,
      recordingSchedules,
      mail,
      noticeBatches,
      auth,
      users: usersService,
      passwordReset,
      getUser: (id) => users.get(id),
      // La deja new-certificate.ps1. Se lee en cada pedido: si se regenera, no hay que reiniciar.
      networkCa: () => {
        try {
          return readFileSync(path.join(config.paths.data, 'certs', 'sti-catcher-ca.crt'), 'utf8');
        } catch {
          return null;
        }
      },
    },
    // En desarrollo la web la sirve Vite (otro puerto) y los POST llegan con su Origin.
    ...(config.nodeEnv === 'development'
      ? { extraOrigins: ['http://127.0.0.1:5173', 'http://localhost:5173'] }
      : {}),
    filesDir: storage.filesDir,
    webDistDir: config.nodeEnv === 'production' ? path.join(repoRoot, 'apps', 'web', 'dist') : null,
    https: config.server.https
      ? {
          cert: readFileSync(config.server.https.certPath),
          key: readFileSync(config.server.https.keyPath),
        }
      : null,
  });

  // WinSW detiene el servicio enviando Ctrl+C (SIGINT). Orden: cortar jobs
  // (matan sus procesos y quedan "interrumpido"), cerrar HTTP y SSE, cerrar la base.
  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'Deteniendo el servidor');
    recordings.stop();
    recordingSchedules.stop();
    retention.stop();
    notifyJob?.stop();
    queue
      .stop()
      // Los avisos de los trabajos que cortó el apagado salen antes de cerrar.
      .then(() => notifyJob?.drain(5000))
      .then(() => app.close())
      .then(() => {
        db.close();
        lock.release();
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'Error al detener el servidor');
        lock.release();
        process.exit(1);
      });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await app.listen({ host: config.server.host, port: config.server.port });
  queue.start();
  // Cierra grabaciones abandonadas, incluidas las que quedaron abiertas antes de un reinicio.
  recordings.start();
  // Avisa las grabaciones programadas que no empezaron (también las de antes de un reinicio).
  recordingSchedules.start();
  // Retención: una pasada ahora y después cada hora (RETENTION_DAYS=0 la desactiva).
  retention.start();
  // Los que cortó un reinicio también avisan (D-105): solos o dentro de su pedido,
  // que revisa el barrido (que además cierra los pedidos abandonados).
  notifyJob?.notifyInterrupted(
    recovery.interruptedJobIds.flatMap((id) => {
      const record = repo.get(id);
      return record ? [record] : [];
    }),
  );
  notifyJob?.start();
  const protocol = config.server.https ? 'https' : 'http';
  logger.info(`Escuchando en ${protocol}://${config.server.host}:${String(config.server.port)}`);
}

main().catch((error: unknown) => {
  // El logger puede no existir todavía (p. ej. .env inválido): va a stderr.
  if (error instanceof ConfigError || error instanceof InstanceLockError) {
    console.error(`\n[STI-Catcher] ${error.message}\n`);
  } else {
    console.error('[STI-Catcher] Error fatal al iniciar:', error);
  }
  process.exit(1);
});
