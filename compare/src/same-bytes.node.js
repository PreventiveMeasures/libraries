// Node's memcmp: three or four times as fast again as same-bytes.js past a few hundred bytes.

import { Buffer } from 'node:buffer'

export const sameBytes = (x, y) => x.length === y.length && Buffer.compare(x, y) === 0
