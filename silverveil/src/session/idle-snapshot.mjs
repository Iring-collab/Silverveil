// A short, non-waiting checkpoint reservation. Ordinary inbound appends never
// acquire this lock. All operations inside it are synchronous metadata or a
// single bounded append; never parse a conversation or call a worker here.
import fs from 'node:fs';
import path from 'node:path';

export const IDLE_MAX_APPEND_BYTES = 128 * 1024;
const fileStamp = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
const regular = s => s.isFile() && s.nlink === 1n && s.ino > 0n;
const stat = p => fs.lstatSync(p, { bigint: true });

export function idleSnapshot(root, id) {
  if (!/^[\w-]{1,180}$/.test(id)) return null;
  const dir = path.join(root, id);
  const folder = stat(dir);
  if (!folder.isDirectory() || !folder.ino) return null;
  const file = path.join(dir, 'frames.jsonl');
  const index = path.join(dir, 'index.jsonl');
  const f = stat(file), i = stat(index);
  // Model/scope/project changes live outside the individual frame log. Do not
  // load the metadata map; invalidating on unrelated edits is conservative.
  let metaStamp = '-';
  try {
    const meta = stat(path.join(path.dirname(root), 'sessions-meta.json'));
    if (!regular(meta)) return null;
    metaStamp = fileStamp(meta);
  } catch (err) { if (err.code !== 'ENOENT') return null; }
  if (!regular(f) || !regular(i) || !Number.isSafeInteger(Number(f.size))) return null;
  return {
    id, root, file, index, size: Number(f.size), modified: Number(f.mtimeNs / 1000000n),
    activityMtimeMs: Number(f.mtimeNs / 1000000n) + Number(f.mtimeNs % 1000000n) / 1e6,
    stamp: fileStamp(f), indexStamp: fileStamp(i),
    version: [fileStamp(folder), fileStamp(f), fileStamp(i), metaStamp].join('/')
  };
}

export function matchesIdleFile(fd, expected) {
  const s = fs.fstatSync(fd, { bigint: true });
  return regular(s) && fileStamp(s) === expected;
}

export function withIdleSnapshot(root, id, fn) {
  if (!/^[\w-]{1,180}$/.test(id)) return null;
  const lock = path.join(path.dirname(root), '.idle-checkpoint-' + id + '.lock');
  let handle;
  try {
    handle = fs.openSync(lock, 'wx', 0o600);
    const snapshot = idleSnapshot(root, id);
    return snapshot && fn(snapshot);
  } catch { return null; }
  finally {
    if (handle !== undefined) {
      try {
        const made = fs.fstatSync(handle, { bigint:true });
        const found = stat(lock);
        if (made.dev === found.dev && made.ino === found.ino) fs.unlinkSync(lock);
      } catch { /* a future attempt will defer if the reservation remains */ }
      try { fs.closeSync(handle); } catch {}
    }
  }
}

// Normally one append. A short write may only finish its own confirmed
// contiguous suffix on the same descriptor. Do not replay the whole pair.
function writeBounded(fd, file, bytes, stamp) {
  const before = fs.fstatSync(fd, {bigint:true});
  if (!regular(before) || fileStamp(before) !== stamp) return false;
  const at = count => {
    const s = fs.fstatSync(fd, {bigint:true});
    return regular(s) && s.dev === before.dev && s.ino === before.ino &&
      s.size === before.size + BigInt(count) && fileStamp(s) === fileStamp(stat(file));
  };
  const n = fs.writeSync(fd, bytes);
  if (!at(n)) return false;
  if (n === bytes.length) return true;
  if (n < 1 || n > bytes.length) return false;
  const ownsTail = count => {
    if (!at(count)) return false;
    const stamp = fileStamp(fs.fstatSync(fd, {bigint:true}));
    const written = Buffer.alloc(count);
    return fs.readSync(fd, written, 0, count, before.size) === count &&
      written.equals(bytes.subarray(0, count)) && at(count) &&
      fileStamp(fs.fstatSync(fd, {bigint:true})) === stamp;
  };
  if (!ownsTail(n)) return false;
  let total = n;
  try {
    total += fs.writeSync(fd, bytes, n, bytes.length - n, null);
    if (total === bytes.length) return at(total);
  } catch { /* a throw alone proves nothing about the bytes on disk */ }
  // The one synchronous writer may undo ONLY its proven, incomplete append.
  // On an unexpected extent, path/inode swap, foreign bytes or read failure
  // leave the log untouched. The store drops its fds to isolate a torn line
  // on next open, as it already does after process interruption.
  if (total >= n && total < bytes.length && Number.isSafeInteger(Number(before.size)) &&
      ownsTail(total)) {
    try { fs.ftruncateSync(fd, Number(before.size)); }
    catch {
      // Some append-only descriptors (notably Windows) reject ftruncate.
      // Seal a proven torn line for other already-open writers on this file.
      // If the volume remains unwritable, ordinary reopen also separates it.
      if (bytes[total - 1] !== 10 && ownsTail(total)) fs.writeSync(fd, Buffer.from('\n'));
    }
  }
  return false;
}

// No O_CREAT: an archive, deletion or replacement must not recreate a session.
export function appendIdlePair(snapshot, data, indexRow, canCommit) {
  const flags = fs.constants.O_APPEND | fs.constants.O_RDWR | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);
  let fd, idx, failure = 'deferred';
  try {
    fd = fs.openSync(snapshot.file, flags);
    idx = fs.openSync(snapshot.index, flags);
    if (!canCommit() || !matchesIdleFile(idx, snapshot.indexStamp) ||
        !matchesIdleFile(fd, snapshot.stamp) ||
        idleSnapshot(snapshot.root, snapshot.id)?.version !== snapshot.version) return 'deferred';
    // The single-writer SessionStore is synchronous: no yield between the last
    // version check and appending both native frames in one O_APPEND write.
    failure = 'short-write';
    if (!writeBounded(fd, snapshot.file, data, snapshot.stamp)) return failure;
    failure = 'index-pending';
    if (!writeBounded(idx, snapshot.index, indexRow, snapshot.indexStamp)) return failure;
    return 'committed';
  } catch { return failure; }
  finally {
    for (const handle of [fd, idx]) if (handle !== undefined) {
      try { fs.closeSync(handle); } catch {}
    }
  }
}
