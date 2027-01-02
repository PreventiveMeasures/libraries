// A commit as git writes one, a packfile of objects, and github.com's
// git-upload-pack answer carrying one, as the protocol v2 fetch reads them.

import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'

const TYPES = { commit: 1, tree: 2, blob: 3, tag: 4 }

// The commit object of `text`, by its id.
export function commit(text) {
  const data = Buffer.from(text)
  return { id: createHash('sha1').update(`commit ${data.length}\0`).update(data).digest('hex'), type: 'commit', data }
}

export const commitOf = (tree, message = 'acme\n') => commit(`tree ${tree}\nauthor Acme <acme@example.com> 0 +0000\ncommitter Acme <acme@example.com> 0 +0000\n\n${message}`)

export function packOf(...objects) {
  const parts = [Buffer.from('PACK'), Buffer.from([0, 0, 0, 2]), Buffer.alloc(4)]
  parts[2].writeUInt32BE(objects.length)
  for (const { type, data } of objects) {
    const header = []
    let size = data.length
    let byte = (TYPES[type] << 4) | (size & 15)
    size = Math.floor(size / 16)
    while (size > 0) {
      header.push(byte | 0x80)
      byte = size & 0x7f
      size = Math.floor(size / 128)
    }
    header.push(byte)
    parts.push(Buffer.from(header), deflateSync(data))
  }
  const body = Buffer.concat(parts)
  return Buffer.concat([body, createHash('sha1').update(body).digest()])
}

// A packet line of git's: its length in hex, itself included, and the data.
export const pkt = (data) => Buffer.concat([Buffer.from((data.length + 4).toString(16).padStart(4, '0')), Buffer.from(data)])

// As GitHub answers a fetch with `deepen 1`: shallow-info, then the pack on
// side-band 1, a progress line on 2 among it, cut into pieces of `piece`.
export function uploadPackAnswer(pack, { sha = '0'.repeat(40), piece = 65515 } = {}) {
  const pieces = []
  for (let at = 0; at < pack.length; at += piece) pieces.push(pkt(Buffer.concat([Buffer.from([1]), pack.subarray(at, at + piece)])))
  return Buffer.concat([pkt('shallow-info\n'), pkt(`shallow ${sha}\n`), Buffer.from('0001'), pkt('packfile\n'), pkt('\u0002Enumerating objects: 1, done.\n'), ...pieces, Buffer.from('0000')])
}
