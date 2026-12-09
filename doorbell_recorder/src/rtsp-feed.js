// @ts-check
/**
 * Hands RTP packets to ffmpeg over a local TCP connection: a tiny RTSP server
 * that serves one stream to one client.
 *
 * Why not plain UDP? A UDP socket only holds about 200 KB on a stock Linux
 * kernel. When a clip starts, the first second or so of video arrives while
 * ffmpeg is still starting, so it's handed over in one burst, and the kernel
 * silently dropped part of it. That's what broke up the picture early in clips.
 * Over TCP nothing is dropped: if ffmpeg falls behind for a moment (that burst,
 * or a slow SD card), the data waits for it.
 */
import net from 'node:net';
import crypto from 'node:crypto';

/** Requests we don't need to understand are answered with a plain OK. */
const PUBLIC_METHODS = 'OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER';

export class RtspFeed {
  /**
   * @param {{ sdp: string, tracks: number }} opts
   *   sdp: the stream description, with "a=control:trackID=<n>" on each media section.
   *   tracks: how many media sections it has (track 0, 1, ...).
   */
  constructor({ sdp, tracks }) {
    this.sdp = sdp;
    /** @type {(number | null)[]} The interleaved channel ffmpeg asked for, per track. */
    this.channels = Array.from({ length: tracks }, () => null);
    this.session = crypto.randomBytes(6).toString('hex');
    this.url = '';
    /** @type {net.Socket | null} */
    this.socket = null;
    this.playing = false;
    this.ended = false;
    /** @type {{ track: number, packet: Buffer }[]} Packets sent before ffmpeg said PLAY. */
    this.pending = [];
    this.server = net.createServer((socket) => this.onConnection(socket));
    this.server.on('error', () => {});
  }

  /** @returns {Promise<string>} The URL to give ffmpeg. */
  listen() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        const { port } = /** @type {net.AddressInfo} */ (this.server.address());
        this.url = `rtsp://127.0.0.1:${port}/doorbell`;
        resolve(this.url);
      });
    });
  }

  /** @param {net.Socket} socket */
  onConnection(socket) {
    // One client only. A connection after end() is still served, so packets
    // queued while ffmpeg was starting up are written before it's closed.
    if (this.socket) {
      socket.destroy();
      return;
    }
    this.socket = socket;
    this.server.close();
    socket.setNoDelay(true);
    socket.on('error', () => {});
    /** @type {Buffer} */
    let buf = Buffer.alloc(0);
    socket.on('data', (data) => {
      buf = this.consume(Buffer.concat([buf, data]));
    });
  }

  /**
   * Handles every complete request in buf and returns what's left.
   * @param {Buffer} buf
   */
  consume(buf) {
    for (;;) {
      if (!buf.length) return buf;
      if (buf[0] === 0x24) {
        // '$': interleaved data from ffmpeg (its RTCP reports). Not needed.
        if (buf.length < 4) return buf;
        const size = 4 + buf.readUInt16BE(2);
        if (buf.length < size) return buf;
        buf = buf.subarray(size);
        continue;
      }
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return buf.length > 65536 ? Buffer.alloc(0) : buf;
      const lines = buf.subarray(0, end).toString('latin1').split('\r\n');
      /** @type {Record<string, string>} */
      const headers = {};
      for (const line of lines.slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      const total = end + 4 + (Number(headers['content-length']) || 0);
      if (buf.length < total) return buf;
      buf = buf.subarray(total);
      const [method = '', url = ''] = lines[0].split(' ');
      this.respond(method.toUpperCase(), url, headers);
    }
  }

  /**
   * @param {string} method
   * @param {string} url
   * @param {Record<string, string>} headers
   */
  respond(method, url, headers) {
    const socket = this.socket;
    if (!socket || socket.destroyed) return;
    let status = '200 OK';
    let body = '';
    /** @type {string[]} */
    const extra = [];
    if (method === 'OPTIONS') {
      extra.push(`Public: ${PUBLIC_METHODS}`);
    } else if (method === 'DESCRIBE') {
      extra.push(`Content-Base: ${this.url}/`, 'Content-Type: application/sdp');
      body = this.sdp;
    } else if (method === 'SETUP') {
      const track = Number(/trackID=(\d+)/.exec(url)?.[1] ?? -1);
      const ch = /interleaved=(\d+)(?:-(\d+))?/.exec(headers.transport ?? '');
      if (!ch || track < 0 || track >= this.channels.length) {
        status = '461 Unsupported Transport';
      } else {
        const rtp = Number(ch[1]);
        const rtcp = ch[2] === undefined ? rtp + 1 : Number(ch[2]);
        this.channels[track] = rtp;
        extra.push(`Transport: RTP/AVP/TCP;unicast;interleaved=${rtp}-${rtcp}`, `Session: ${this.session};timeout=60`);
      }
    } else {
      // PLAY, TEARDOWN, and keep-alives such as GET_PARAMETER.
      extra.push(`Session: ${this.session}`);
      if (method === 'PLAY') extra.push('Range: npt=0.000-');
    }
    const head = [`RTSP/1.0 ${status}`, `CSeq: ${headers.cseq ?? '0'}`, ...extra];
    if (body) head.push(`Content-Length: ${Buffer.byteLength(body)}`);
    socket.write(`${head.join('\r\n')}\r\n\r\n${body}`);

    if (method === 'PLAY' && !this.playing) {
      this.playing = true;
      const pending = this.pending;
      this.pending = [];
      for (const { track, packet } of pending) this.write(track, packet);
      if (this.ended) socket.end();
    } else if (method === 'TEARDOWN') {
      socket.end();
    }
  }

  /**
   * Queues one RTP packet for ffmpeg. Packets for a track ffmpeg didn't set up are dropped.
   * @param {number} track
   * @param {Buffer} packet
   */
  send(track, packet) {
    if (this.ended) return;
    if (!this.playing) this.pending.push({ track, packet });
    else this.write(track, packet);
  }

  /**
   * @param {number} track
   * @param {Buffer} packet
   */
  write(track, packet) {
    const channel = this.channels[track];
    const socket = this.socket;
    if (channel == null || !socket || socket.destroyed || packet.length > 0xffff) return;
    const header = Buffer.from([0x24, channel, packet.length >> 8, packet.length & 0xff]);
    socket.write(Buffer.concat([header, packet]));
  }

  /** Bytes still waiting to reach ffmpeg (it's behind if this keeps growing). */
  get backlog() {
    return this.socket?.writableLength ?? 0;
  }

  /**
   * No more packets. Once everything queued has been sent, the connection is
   * closed, which ffmpeg takes as the end of the stream: it finishes the file
   * and exits.
   */
  end() {
    if (this.ended) return;
    this.ended = true;
    // Before PLAY, wait for ffmpeg to ask for the stream, so whatever was
    // queued still gets written; respond() closes the connection then.
    if (this.playing) this.socket?.end();
  }

  /** Drops the connection at once, without waiting for queued packets. */
  destroy() {
    this.ended = true;
    this.server.close();
    this.socket?.destroy();
  }
}
