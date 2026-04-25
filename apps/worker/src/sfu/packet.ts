/**
 * Minimal hand-rolled encoder/decoder for the Cloudflare Realtime
 * WebSocket adapter `Packet` protobuf message:
 *
 *   message Packet {
 *     uint32 sequenceNumber = 1;   // tag=1, wire=0 (varint)
 *     uint32 timestamp      = 2;   // tag=2, wire=0 (varint)
 *     bytes  payload        = 5;   // tag=5, wire=2 (length-delimited)
 *   }
 *
 * We only use `payload` for ingest (buffer mode) and read all three on
 * stream egress. Hand-rolled to avoid a protobuf-es dependency.
 */

export interface Packet {
  sequenceNumber?: number;
  timestamp?: number;
  payload: Uint8Array;
}

function writeVarint(out: number[], value: number): void {
  while (value > 0x7f) {
    out.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  out.push(value & 0x7f);
}

function readVarint(buf: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let i = offset;
  while (i < buf.length) {
    const b = buf[i]!;
    value |= (b & 0x7f) << shift;
    i++;
    if ((b & 0x80) === 0) return { value: value >>> 0, next: i };
    shift += 7;
  }
  throw new Error("varint overran buffer");
}

/** Encode a payload-only Packet (ingest "buffer" mode). */
export function encodePayloadPacket(payload: Uint8Array): Uint8Array {
  // tag 5 << 3 | wire 2  = 0x2A
  const out: number[] = [0x2a];
  writeVarint(out, payload.length);
  const header = new Uint8Array(out);
  const result = new Uint8Array(header.length + payload.length);
  result.set(header, 0);
  result.set(payload, header.length);
  return result;
}

/** Decode a `Packet` message. Throws on malformed input. */
export function decodePacket(buf: Uint8Array): Packet {
  let i = 0;
  let sequenceNumber: number | undefined;
  let timestamp: number | undefined;
  let payload = new Uint8Array(0);
  while (i < buf.length) {
    const key = readVarint(buf, i);
    i = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 0) {
      const v = readVarint(buf, i);
      i = v.next;
      if (fieldNumber === 1) sequenceNumber = v.value;
      else if (fieldNumber === 2) timestamp = v.value;
    } else if (wireType === 2) {
      const len = readVarint(buf, i);
      i = len.next;
      const slice = buf.subarray(i, i + len.value);
      i += len.value;
      if (fieldNumber === 5) payload = new Uint8Array(slice); // copy out
    } else {
      throw new Error(`unsupported wire type ${wireType} at field ${fieldNumber}`);
    }
  }
  return { sequenceNumber, timestamp, payload };
}
