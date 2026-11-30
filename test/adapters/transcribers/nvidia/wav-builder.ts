/** Helpers to build WAV buffers in tests. */
export const fmtChunk = (opts: {
  tag?: number;
  channels?: number;
  sampleRate?: number;
  bits?: number;
  extensibleTag?: number;
}): Buffer => {
  const { tag = 1, channels = 1, sampleRate = 16000, bits = 16, extensibleTag } = opts;
  const size = extensibleTag === undefined ? 16 : 40;
  const b = Buffer.alloc(8 + size);
  b.write("fmt ", 0, "ascii");
  b.writeUInt32LE(size, 4);
  b.writeUInt16LE(extensibleTag === undefined ? tag : 0xfffe, 8);
  b.writeUInt16LE(channels, 10);
  b.writeUInt32LE(sampleRate, 12);
  b.writeUInt32LE((sampleRate * channels * bits) / 8, 16);
  b.writeUInt16LE((channels * bits) / 8, 20);
  b.writeUInt16LE(bits, 22);
  if (extensibleTag !== undefined) {
    b.writeUInt16LE(22, 24); // cbSize
    b.writeUInt16LE(bits, 26); // valid bits
    b.writeUInt32LE(4, 28); // channel mask
    b.writeUInt16LE(extensibleTag, 32); // first 2 bytes of the sub-format GUID
  }
  return b;
};

export const chunk = (id: string, body: Buffer, declaredSize = body.length): Buffer => {
  const pad = body.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  const h = Buffer.alloc(8);
  h.write(id, 0, "ascii");
  h.writeUInt32LE(declaredSize, 4);
  return Buffer.concat([h, body, pad]);
};

export const riff = (...chunks: Buffer[]): Buffer => {
  const body = Buffer.concat([Buffer.from("WAVE", "ascii"), ...chunks]);
  const h = Buffer.alloc(8);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
};
