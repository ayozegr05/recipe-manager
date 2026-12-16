/**
 * Allowlisted diagnostic representation for log output (Phase 3B audit
 * items A/2, hardened in re-audit findings 1 + final remediation A).
 *
 * Principle: NO untrusted free-form text is ever logged. Scrubbing
 * arbitrary messages/stacks with regexes is insufficient — credentials
 * hide inside quoted JSON, percent-encoded names and unlabelled text.
 * Errors are described by an explicitly allowlisted shape:
 *
 *   Error-like → { name | 'unknown', category,
 *                  code | codeName | type | syscall | signal |
 *                  errno | statusCode, cause?: <same, depth-capped> }
 *   other      → { thrown: primitiveValue | {type, propertyCount?} }
 *
 * Every metadata VALUE passes an explicit allowlist of recognized
 * error names, codes, body-parser types, syscalls and signals;
 * unrecognized strings collapse to generic identifiers (`unknown` /
 * `<other>`) — a crafted `err.name` carrying `password=…` or an
 * `err.code` shaped like `apiKey_…` can never reach the log. Numeric metadata
 * (statusCode, errno, mongo codes) cannot carry text and passes
 * through directly. Property names, function representations and
 * symbol descriptions are never emitted.
 */

const MAX_DEPTH = 5;

// --- Explicit value allowlists ------------------------------------------------

const KNOWN_ERROR_NAMES = new Set([
  // ECMAScript
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  // Application
  'AppError',
  'RequestExpiredError',
  'AssertionError',
  // MongoDB driver
  'MongoError',
  'MongoServerError',
  'MongoDriverError',
  'MongoRuntimeError',
  'MongoAPIError',
  'MongoServerSelectionError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoTimeoutError',
  'MongoServerClosedError',
  'MongoClientClosedError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
  'MongoConnectionPoolClosedError',
  'MongoWaitQueueTimeoutError',
  'MongoParseError',
  'MongoExpiredSessionError',
  'MongoTransactionError',
  'MongoChangeStreamError',
  'MongoCursorExhaustedError',
  'MongoCursorInUseError',
  'MongoGridFSStreamError',
  'MongoGridFSChunkError',
  'MongoDecompressionError',
  'MongoCompatibilityError',
  'MongoMissingDependencyError',
  'MongoSystemError',
  'MongoInvalidArgumentError',
  'MongoMissingCredentialsError',
  'MongoCryptError',
  'MongoBulkWriteError',
  'MongoClientBulkWriteError',
  'MongoOperationTimeoutError',
  'MongoUnexpectedServerResponseError',
  // Mongoose
  'MongooseError',
  'ValidationError',
  'CastError',
  'DocumentNotFoundError',
  'VersionError',
  'ParallelSaveError',
  'StrictModeError',
  'StrictPopulateError',
  'MissingSchemaError',
  'ObjectParameterError',
  'OverwriteModelError',
  'DivergentArrayError',
  'ObjectExpectedError',
  'ValidatorError',
  'MongooseBulkSaveIncompleteError',
  'MongooseServerSelectionError',
  'MongooseBulkWriteError',
  'SetOptionError',
  'KareemOverwrappedError',
  // HTTP frameworks
  'BadRequestError',
  'HttpError',
  'RequestError',
]);

/** POSIX/WinSocket errno codes, DNS codes and library error codes. */
const KNOWN_CODES = new Set([
  'EPERM',
  'ENOENT',
  'ESRCH',
  'EINTR',
  'EIO',
  'ENXIO',
  'E2BIG',
  'ENOEXEC',
  'EBADF',
  'ECHILD',
  'EAGAIN',
  'EWOULDBLOCK',
  'ENOMEM',
  'EACCES',
  'EFAULT',
  'ENOTBLK',
  'EBUSY',
  'EEXIST',
  'EXDEV',
  'ENODEV',
  'ENOTDIR',
  'EISDIR',
  'EINVAL',
  'ENFILE',
  'EMFILE',
  'ENOTTY',
  'ETXTBSY',
  'EFBIG',
  'ENOSPC',
  'ESPIPE',
  'EROFS',
  'EMLINK',
  'EPIPE',
  'EDOM',
  'ERANGE',
  'EDEADLK',
  'ENAMETOOLONG',
  'ENOLCK',
  'ENOSYS',
  'ENOTEMPTY',
  'ELOOP',
  'ENOMSG',
  'EIDRM',
  'ENOSTR',
  'ENODATA',
  'ETIME',
  'ENOSR',
  'ENOLINK',
  'EPROTO',
  'EMULTIHOP',
  'EBADMSG',
  'EOVERFLOW',
  'EILSEQ',
  'EUSERS',
  'EADDRINUSE',
  'EADDRNOTAVAIL',
  'EAFNOSUPPORT',
  'EALREADY',
  'EBADFD',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EDESTADDRREQ',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'EINPROGRESS',
  'EISCONN',
  'ENETDOWN',
  'ENETRESET',
  'ENETUNREACH',
  'ENOBUFS',
  'ENOPROTOOPT',
  'ENOTCONN',
  'ENOTSOCK',
  'EOPNOTSUPP',
  'EPFNOSUPPORT',
  'EPROTONOSUPPORT',
  'EPROTOTYPE',
  'ESHUTDOWN',
  'ESOCKTNOSUPPORT',
  'ETIMEDOUT',
  'ETOOMANYREFS',
  'ENOTSUP',
  'WSAEACCES',
  'WSAEADDRINUSE',
  'WSAECONNREFUSED',
  'WSAECONNRESET',
  'WSAEINVAL',
  'WSAEISCONN',
  'WSAENETUNREACH',
  'WSAENOTSOCK',
  'WSAETIMEDOUT',
  'WSAEWOULDBLOCK',
  'WSAEPROTONOSUPPORT',
  // DNS
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_BADFLAGS',
  'EAI_FAIL',
  'EAI_FAMILY',
  'EAI_MEMORY',
  'EAI_NONAME',
  'EAI_SERVICE',
  'EAI_SOCKTYPE',
  'EAI_BADHINTS',
  'EAI_PROTOCOL',
  'EAI_OVERFLOW',
  'EAI_CANCEL',
  // Node streams / HTTP internals
  'ABORT_ERR',
  'ERR_HTTP_HEADERS_SENT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ERR_STREAM_CANNOT_PIPE',
  'ERR_STREAM_NULL_VALUES',
  'ERR_STREAM_UNSHIFT_AFTER_END_EVENT',
  'ERR_HTTP2_STREAM_CANCEL',
  'ERR_HTTP_INVALID_STATUS_CODE',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_ARG_VALUE',
  'ERR_OUT_OF_RANGE',
  'ERR_INTERNAL_ASSERTION',
  'ERR_UNHANDLED_ERROR',
  'ERR_WORKER_PATH',
  'ERR_SCRIPT_EXECUTION_TIMEOUT',
  // express-rate-limit validation codes (documented ERR_ERL_* set)
  'ERR_ERL_UNEXPECTED_X_FORWARDED_FOR',
  'ERR_ERL_INVALID_IP_ADDRESS',
  'ERR_ERL_KEY_GEN_IPV6',
  'ERR_ERL_DOUBLE_COUNT',
  'ERR_ERL_HEADERS_NO_BU',
  'ERR_ERL_NO_X_FORWARDED_FOR',
  'ERR_ERL_NO_RATE_LIMIT',
  'ERR_ERL_PERMISSIVE_TRUST_PROXY',
  'ERR_ERL_WAF_ROLES',
  'ERR_ERL_DUPLICATE_REQUESTS',
  'ERR_ERL_OLD_STORE_VERSION',
  'ERR_ERL_OLD_STORE',
  'ERR_ERL_GEN_KEY_IP_UNDEFINED',
  'ERR_ERL_STORE_NOT_MS',
]);

/** MongoDB server `codeName` values (a curated subset — others become `<other>`). */
const KNOWN_CODENAMES = new Set([
  'DuplicateKey',
  'BadValue',
  'NoSuchKey',
  'FailedToParse',
  'NamespaceNotFound',
  'NamespaceExists',
  'Unauthorized',
  'AuthenticationFailed',
  'ProtocolError',
  'IllegalOperation',
  'CommandNotFound',
  'CommandFailed',
  'CommandNotSupported',
  'IndexBuildAborted',
  'IndexNotFound',
  'KeyNotFound',
  'WriteConflict',
  'TemporarilyUnavailable',
  'ExceededTimeLimit',
  'MaxTimeMSExpired',
  'InterruptedAtShutdown',
  'Interrupted',
  'ShutdownInProgress',
  'NotWritablePrimary',
  'NotPrimaryNoSecondaryOk',
  'NotPrimaryOrSecondary',
  'PrimarySteppedDown',
  'HostUnreachable',
  'HostNotFound',
  'NetworkTimeout',
  'SocketException',
  'CursorNotFound',
  'CursorKilled',
  'DocumentValidationFailure',
  'NoProgressMade',
  'OperationFailed',
  'QueryPlanKilled',
  'StaleConfig',
  'StaleEpoch',
  'LockTimeout',
  'ObjectIsBusy',
  'TooManyLogicalSessions',
  'TooManyMatchingDocuments',
  'UnknownError',
  'UnsupportedFormat',
  'UserNotFound',
  'RoleNotFound',
  'AtlasError',
  'ClientMetadataMissingField',
]);

/** body-parser / http-errors `type` values. */
const KNOWN_TYPES = new Set([
  'entity.parse.failed',
  'entity.too.large',
  'entity.failed',
  'entity.verify.failed',
  'entity.charset.mismatch',
  'request.aborted',
  'request.size.invalid',
  'request.entity.too.large',
  'charset.unsupported',
  'encoding.unsupported',
  'parameter.unsupported',
  'stream.not.readable',
  'stream.encoding.set',
  'stream.end',
  'stream.write',
]);

const KNOWN_SYSCALLS = new Set([
  'accept',
  'accept4',
  'access',
  'bind',
  'chmod',
  'chown',
  'close',
  'connect',
  'dup',
  'dup2',
  'execve',
  'fcntl',
  'fsync',
  'ftruncate',
  'getaddrinfo',
  'getnameinfo',
  'getpeername',
  'getsockname',
  'getsockopt',
  'kill',
  'listen',
  'lstat',
  'mkdir',
  'mmap',
  'open',
  'openat',
  'pipe',
  'poll',
  'epoll_wait',
  'epoll_ctl',
  'pread',
  'pwrite',
  'read',
  'readlink',
  'recv',
  'recvfrom',
  'recvmsg',
  'rename',
  'rmdir',
  'select',
  'send',
  'sendfile',
  'sendmsg',
  'sendto',
  'setsockopt',
  'shutdown',
  'socket',
  'spawn',
  'stat',
  'statfs',
  'symlink',
  'unlink',
  'write',
  'writev',
  'scandir',
  'readdir',
  'sleep',
  'nanosleep',
  'waitpid',
  'ioctl',
  'copyfile',
  'realpath',
  'utime',
  'utimes',
  'mkdtemp',
  'watch',
  'posix_spawn',
]);

const KNOWN_SIGNALS = new Set([
  'SIGHUP',
  'SIGINT',
  'SIGQUIT',
  'SIGILL',
  'SIGTRAP',
  'SIGABRT',
  'SIGBUS',
  'SIGFPE',
  'SIGKILL',
  'SIGUSR1',
  'SIGSEGV',
  'SIGUSR2',
  'SIGPIPE',
  'SIGALRM',
  'SIGTERM',
  'SIGSTKFLT',
  'SIGCHLD',
  'SIGCONT',
  'SIGSTOP',
  'SIGTSTP',
  'SIGTTIN',
  'SIGTTOU',
  'SIGURG',
  'SIGXCPU',
  'SIGXFSZ',
  'SIGVTALRM',
  'SIGPROF',
  'SIGWINCH',
  'SIGIO',
  'SIGPWR',
  'SIGSYS',
  'SIGBREAK',
  'SIGINFO',
  'SIGLOST',
]);

/** Structural Error check — covers real Errors AND cross-realm Error
 * objects (Jest VM, workers) plus error-like thrown objects
 * ({name,message,stack} or {type,message,stack}), which get the same
 * allowlisted treatment instead of an opaque object dump. */
const isErrorLike = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' &&
  v !== null &&
  (typeof (v as { name?: unknown }).name === 'string' ||
    (typeof (v as { message?: unknown }).message === 'string' &&
      typeof (v as { stack?: unknown }).stack === 'string'));

/** Coarse error family — a trusted classifier, not free text. */
function errorCategory(err: Record<string, unknown>): string {
  const name = typeof err.name === 'string' ? err.name : '';
  if (name === 'AppError' || name === 'RequestExpiredError') return 'app';
  if (
    name.startsWith('Mongo') ||
    name === 'MongooseError' ||
    name === 'ValidationError' ||
    name === 'CastError'
  ) {
    return 'mongo';
  }
  if (typeof err.type === 'string') return 'client';
  return 'unexpected';
}

/** Allowlisted string: recognized → value, otherwise a generic marker. */
const allowlisted = (value: unknown, set: Set<string>): string | undefined => {
  if (typeof value !== 'string' || value === '') return undefined;
  return set.has(value) ? value : '<other>';
};

/** Finite numbers can't carry text — passed through, else dropped. */
const numeric = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
};

/**
 * Converts any thrown value into the allowlisted diagnostic shape.
 * No message, stack, property name or property VALUE is ever emitted.
 */
export function toLogSafeError(err: unknown, depth = 0): Record<string, unknown> {
  if (err instanceof Error || isErrorLike(err)) {
    const rec = err as Record<string, unknown>;
    const shape: Record<string, unknown> = {
      name: typeof rec.name === 'string' && KNOWN_ERROR_NAMES.has(rec.name) ? rec.name : 'unknown',
      category: errorCategory(rec),
    };

    const code = allowlisted(rec.code, KNOWN_CODES) ?? numeric(rec.code);
    if (code !== undefined) shape.code = code;
    const codeName = allowlisted(rec.codeName, KNOWN_CODENAMES);
    if (codeName !== undefined) shape.codeName = codeName;
    const type = allowlisted(rec.type, KNOWN_TYPES);
    if (type !== undefined) shape.type = type;
    const statusCode = numeric(rec.statusCode);
    if (statusCode !== undefined) shape.statusCode = statusCode;
    const errno = numeric(rec.errno) ?? allowlisted(rec.errno, KNOWN_CODES);
    if (errno !== undefined) shape.errno = errno;
    const syscall = allowlisted(rec.syscall, KNOWN_SYSCALLS);
    if (syscall !== undefined) shape.syscall = syscall;
    const signal = allowlisted(rec.signal, KNOWN_SIGNALS);
    if (signal !== undefined) shape.signal = signal;

    if (rec.cause !== undefined) {
      shape.cause = depth < MAX_DEPTH ? toLogSafeError(rec.cause, depth + 1) : '<depth-capped>';
    }
    return shape;
  }

  if (typeof err === 'string') {
    // A thrown string is pure untrusted text — log only its shape.
    return { thrown: { type: 'string', length: err.length } };
  }
  if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') {
    return { thrown: String(err) };
  }
  if (err === null || err === undefined) return { thrown: String(err) };
  // No function representation or symbol description — type only.
  if (typeof err === 'function') return { thrown: { type: 'function' } };
  if (typeof err === 'symbol') return { thrown: { type: 'symbol' } };

  // Object/array throw — structure only; values and key names are
  // untrusted and never emitted.
  return {
    thrown: {
      type: Array.isArray(err) ? 'array' : 'object',
      propertyCount: Object.keys(err as object).length,
    },
  };
}

// --- Connection-string scrubbing (kept for driver error sanitization) --------

const URI_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^\s'"/:@]+:[^\s'"]*@/gi;

/**
 * Strips `scheme://user:pass@` credentials from a URI-bearing string —
 * greedy to the LAST '@' so userinfo containing '@' is fully eaten.
 * Used by `sanitizeMongoError` for driver messages that echo the
 * connection string; NOT used for general error text (see the
 * allowlisted shape above).
 */
export function redactCredentials(text: string): string {
  return text.replace(URI_CREDENTIALS, '$1<redacted>@');
}
