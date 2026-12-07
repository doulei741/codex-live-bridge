'use strict';

const fs = require('node:fs');

const FILE_LOCK_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const retrySleep = new Int32Array(new SharedArrayBuffer(4));

function retryFileLock(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      if (attempt >= 3 || !FILE_LOCK_ERRORS.has(error.code)) throw error;
      Atomics.wait(retrySleep, 0, 0, 5 * (attempt + 1));
    }
  }
}

function publishSnapshot(pending, target) {
  return retryFileLock(() => fs.renameSync(pending, target));
}

module.exports = { publishSnapshot, retryFileLock, FILE_LOCK_ERRORS };
