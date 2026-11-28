import { cleanName } from "./names.js";
import { VIDEO_CAP } from "./net.js";
import { NostrSignal, NOSTR_OK } from "./nsig.js";
import { Big, BIG_OK, makeKeys } from "./big.js";
import { Fwd } from "./fwd.js";
import { HostDocs, pubOf, ownsCode, newSigner, helloProof, helloOk, LIST_MAX, idOf, idProof, hostHello, serverIndex } from "./hostauth.js";
// Direct (mesh) WebRTC between everyone in a room. The signaling server only passes handshakes;
// audio, video, chat and the board go device to device.
//
// Who offers: the newcomer offers to everyone already there. Every connection carries one audio
// and one video sender (swapped with replaceTrack, so no renegotiation) and one data channel
// (negotiated id 0, created by both sides).
//
// Finding each other: through public Nostr relays first (nsig.js), so an ordinary call never touches our server
// and its free daily allowance. The server is used only when the call needs it: the host started it locked or
// with a passcode, someone was sent out of it, a host uses a host control (then everyone in the call opens the
// server link and newcomers are told to use it too), or no relay can be reached.
const MESH_MAX = 16; // same as the server's: big_test.py

// the signalling heartbeat (APP-RULES 251); tests make it shorter with ?beat=0.1 (never under 1 s a ping)
const BEAT_X = typeof location === "undefined" ? 1 : Math.max(0.05, Math.min(1, Number(new URLSearchParams(location.search).get("beat")) || 1));
const PING_MS = 20000 * BEAT_X, PONG_MS = 8000 * BEAT_X;

// Cloudflare's only (safety round 2, J17): the privacy page names it; no other company learns who is in a call.
const ICE =[{ urls: ["stun:stun.cloudflare.com:3478"] }];

/**
 * A sender's settings, one change at a time and always the latest. The browser refuses a setParameters call while
 * the one before it on that sender is still under way, and the refusal was dropped unseen, so in a busy call the
 * "off" of the video cap was sometimes the one lost and pictures kept flowing (2026-11-23: 16 people, up to 15
 * videos with a cap of 9). `edit` changes the parameters in place; returning false skips the change.
 */
/** pauses before trying a refused change again; after the last one the change is dropped (tune() runs again later) */
export const SETPARAMS_RETRY_MS = [300, 1000, 3000];
// A tree link (big calls) has no helper to fall back on: the link to my parent is tried again this often, for as
// long as the server keeps them my parent (2026-11-24 tree_test: one failed link cut a device off for good).
export const TREE_RETRY_MS = 10000;
// the link to my tree parent failed this many times in a row (two quick retries, then the tree retry): ask the
// server to hang me on someone else (worker index.js tree-move)
export const TREE_MOVE_AFTER = 3;
export function setParams(sender, edit) {
  sender.__nextEdit = edit;
  if (sender.__setting) return sender.__setting;
  const step = async () => {
    let retried = null, tries = 0;
    while (sender.__nextEdit) {
      const e = sender.__nextEdit;
      sender.__nextEdit = null;
      let params;
      try {
        params = sender.getParameters();
      } catch {
        break;
      }
      if (e(params) === false) continue;
      let refused = false;
      await sender.setParameters(params).catch((err) => {
        console.warn("juntos: video settings", err && err.name, err && err.message);
        // 2026-11-24 big_test: Chrome refuses with InvalidModificationError "modified RTCP parameters" while a
        // renegotiation is under way, and a change tried again at once was refused too (8 in j_big7). Try the same
        // change again on fresh parameters after a pause (SETPARAMS_RETRY_MS), unless a newer one is waiting.
        refused = err && err.name === "InvalidModificationError";
      });
      if (!refused) { retried = null; tries = 0; continue; }
      if (retried !== e) { retried = e; tries = 0; }
      if (tries >= SETPARAMS_RETRY_MS.length) continue;
      await new Promise((r) => setTimeout(r, SETPARAMS_RETRY_MS[tries++]));
      if (!sender.__nextEdit) sender.__nextEdit = e;
    }
    sender.__setting = null;
  };
  sender.__setting = step();
  return sender.__setting;
}

export function randomId() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
}

// Which of the room servers a call starts on (hostauth.js: new codes pick the game host)
export { serverIndex };

export class Mesh extends EventTarget {
  constructor({ room, name, signalUrl, backupUrl, key, knock, pass, opts, relays }) {
    super();
    this.relays = relays; // null: our server only (tests, local development); [] = the public list; or test relays
    this.viaN = new Set(); // people whose handshake goes through the relays
    this.helloSeen = new Set();
    this.srv = false; // using our server
    this.pass = pass || ""; // the call's passcode, if it has one (typed, or from the link)
    this.opts = opts || null; // the host's choices when starting the call: { lock, pass }
    this.key = key || ""; // only the person who started the call has it: host controls
    this.knock = !!knock; // sent out of this call before: ask to come back in
    this.hosts = new Set(); // ids of the hosts among the others (the host and the co-hosts)
    this.owners = new Set(); // which of them started the call
    this.room = room;
    this.name = name;
    this.signalUrl = signalUrl; // Cloudflare's (also hands out relay credentials)
    // the room servers: Cloudflare's and the one on the game host, both running the same room code. Each call
    // uses one, picked from its code (so the load is shared and every device of a call picks the same); when it
    // can't be reached, the other. Kleider, 2026-11-18: "all parts of the app should work even if one the pieces
    // break down".
    this.servers = [signalUrl, backupUrl].filter(Boolean);
    this.si = serverIndex(room, this.servers.length);
    this.fails = 0; // servers that failed to open in a row
    // this visit's key and id: the id is the start of the key, so nobody else can speak as me (safety round 2, J1/J2)
    this.signer = newSigner();
    this.id = idOf(this.signer.pub);
    this.idpP = idProof(this.signer.sk, room, this.id).then((p) => (this.idp = p)).catch(() => "");
    this.peers = new Map(); // id -> { pc, dc, name, stream, audio, video }
    this.audioTrack = null;
    this.videoTrack = null;
    this.closed = false;
    // who gets my sound and picture (breakout rooms: only the people in my room); everyone by default
    this.route = () => true;
    // big calls (past MESH_MAX): the room server arranges a tree, big.js carries sound, pictures and messages
    this.big = null;
    // two people who can't connect: someone connected to both passes things on (fwd.js)
    this.fwd = new Fwd(this);
    this.known = new Map(); // id -> name: everyone the server says is in the call
    this.pubs = new Map(); // id -> their signing key (messages passed along the tree are signed)
    this.meHost = !!this.key;
    this.keysP = BIG_OK ? makeKeys().then((k) => (this.keys = k)).catch(() => null) : Promise.resolve(null);
    // host controls kept by the devices themselves in a call without our server (hostauth.js)
    this.hd = new HostDocs(room);
    this.since = Date.now(); // when I came (an end made before it is an old one)
    this.hpub = pubOf(this.key);
    this.cks = new Map(); // id -> their key for this visit (a co-host signs with it)
    this.knocking = new Map(); // id -> name: asking to join while the call is locked
    // the host's proof for its hellos and answers: made now, so nothing goes out without it (the relays replay old
    // hellos at once; an answer without the proof is ignored by a locked call, and then nobody calls)
    this.hproofP = this.selfHost ? helloProof(this.key, this.room, this.id).then((p) => (this.hproof = p)).catch(() => "") : Promise.resolve("");
  }

  // I started this call and its code proves it: my host controls need no server
  get selfHost() {
    return !!this.hpub && ownsCode(this.hpub, this.room);
  }

  get canSign() {
    return this.selfHost || (!!this.hd.doc && this.hd.doc.cos[this.id] === this.signer.pub);
  }

  // a host or co-host is in the call to let people in
  hostHere() {
    return this.meHost || [...this.hosts].some((id) => this.peers.has(id));
  }

  get amHost() {
    return this.meHost;
  }

  // how many people this device offers to pass the call on to, in a big call
  get kidCap() {
    if (!BIG_OK) return 1;
    const phone = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent || "");
    return phone ? 2 : (navigator.hardwareConcurrency || 4) >= 8 ? 4 : 3;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  connect() {
    // the server decides who comes in: started locked / with a passcode, or I was sent out before
    // (a call whose code proves who its host is can be locked without the server: the devices keep the host's choices)
    if (!NOSTR_OK || this.relays == null || this.pass || (this.opts && (this.opts.pass || (this.opts.lock && !this.selfHost)))) return this.goServer();
    this.listen().then(async (up) => {
      if (this.closed || this.srv) return;
      if (!up) return this.goServer();
      this.emit("signal-open", { relays: up });
      // (a host coming back may already have the call's document, through the relays: that one stays)
      if (this.selfHost && !this.hd.doc) await this.takeHs(await this.hd.next((d) => ((d.locked = !!(this.opts && this.opts.lock)), (d.host = this.id)), { hostSk: this.key, name: this.name }).catch(() => null));
      if (this.selfHost) this.freshTimer = setInterval(() => !this.closed && !this.srv && this.hd.doc && this.signedHost({ t: "_fresh" }), 6 * 3600 * 1000);
      if (this.key && !this.hd.doc) this.emit("host", { t: "room", locked: false, host: true, owner: true, pass: false, serverless: true });
      this.hello();
      this.emit("joined", { count: this.peers.size });
      // nobody answered: maybe the call uses our server (planned with a passcode or ask-to-join; or the relays
      // that the people in it use aren't reachable from here). One question to the server, only in that case.
      setTimeout(async () => {
        if (this.closed || this.srv || this.peers.size || this.viaN.size || this.key || this.waitingN) return;
        for (const i of this.servers.map((_, k) => (this.si + k) % this.servers.length))
          try {
            const r = await (await fetch(`${this.servers[i].replace(/^ws/, "http")}/info/${this.room}`, { cache: "no-store" })).json();
            if (r.server) {
              this.si = i;
              this.goServer();
            }
            break;
          } catch (_) {}
      }, 4500);
    });
  }

  // listen on the relays (also in a call that uses the server: newcomers there are told to use it)
  listen() {
    if (!this.ns) this.ns = new NostrSignal({ room: this.room, relays: this.relays && this.relays.length ? this.relays : null, onMsg: (m, pub) => this.onRelay(m, pub), signer: this.signer });
    return this.ns.ready;
  }

  // say I'm here: now and twice more (a relay can be slow); later, again while I'm alone, for whoever comes
  async hello() {
    await this.hproofP;
    const say = () => this.sayHello();
    say();
    setTimeout(say, 1500);
    setTimeout(say, 4000);
    clearInterval(this.aloneTimer);
    this.aloneTimer = setInterval(() => !this.peers.size && say(), 20000);
  }

  proof() {
    return this.hproof ? { hp: this.hpub, hsig: this.hproof } : {};
  }

  // may this person connect to me (a locked call: only those let in, the hosts, or the host proving it)
  async mayCome(m) {
    const st = this.hd.doc;
    if (!st || !(st.locked || m.knock) || st.admit.includes(m.from) || m.from === st.host || st.cos[m.from]) return true;
    // I'm the newcomer: they're in already. Not in a locked call: there only those let in and the hosts answer for
    // it (safety round 3, N9: someone outside could answer first and get my camera)
    if (m.t === "here" && !this.peers.size && !this.meHost && !st.locked) return true;
    if (!this.hostHere()) return true; // nobody here could let them in
    return !!(m.hp && (await helloOk(m.hp, m.hsig, this.room, m.from)));
  }

  sayHello() {
    if (!this.closed && !this.srv) this.ns.send({ t: "hello", from: this.id, name: this.name, ck: this.signer.pub, ...(this.knock ? { knock: 1 } : {}), ...this.proof() });
  }

  async onRelay(m, pub) {
    if (this.closed || !m || typeof m.from !== "string" || m.from === this.id || (m.to && m.to !== this.id)) return;
    if (!/^[A-Za-z0-9_-]{6,40}$/.test(m.from)) return;
    // the sender is whoever signed the event (nsig.js checks the signature): an id is the start of its key, so
    // nobody can speak as someone else (safety round 2, J1); the key they show co-hosts by is that same key
    if (typeof pub !== "string" || m.from !== idOf(pub) || (m.ck !== undefined && m.ck !== pub)) return;
    const name = typeof m.name === "string" ? cleanName(m.name, 60) : "";
    if (m.t === "hello") {
      // new people: past the first 16, a few a minute (safety round 3, N7: hellos under thousands of made-up keys
      // made every device answer each on every relay)
      const ever = (this.everKeys ||= new Set());
      if (!ever.has(m.from)) {
        const r = (this.newKeys = this.newKeys && Date.now() - this.newKeys.at < 60000 ? this.newKeys : { at: Date.now(), n: 0 });
        if (ever.size >= 16 && ++r.n > 6) return;
        if (ever.size < 2000) ever.add(m.from);
      }
      this.helloSeen.add(m.from);
      await this.hproofP;
      if (this.srv) return void this.ns.send({ t: "srv", from: this.id, to: m.from, url: this.srvUrl || this.servers[this.si] });
      if (this.peers.has(m.from)) return;
      if (typeof m.ck === "string" && /^[0-9a-f]{64}$/.test(m.ck)) this.cks.set(m.from, m.ck);
      const st = this.hd.doc;
      if (st && (st.out.includes(m.from) || st.deny.includes(m.from))) return; // sent out: no answer
      if (!(await this.mayCome(m))) {
        // the call is locked: they wait until a host or co-host lets them in (the hosts tell them so)
        const knew = this.knocking.has(m.from);
        if (!knew && this.knocking.size >= 50) return; // at most 50 waiting at once
        this.knocking.set(m.from, name);
        if (!this.meHost) return;
        // (only "locked": someone not let in gets no document of the call, safety round 3, N1)
        this.ns.send({ t: "locked", from: this.id, to: m.from });
        if (!knew) this.emit("host", { t: "knock", id: m.from, name });
        return;
      }
      if (this.peers.size + 1 >= MESH_MAX) {
        // the call is as big as a direct link to everyone allows: the server arranges it as a tree from here
        if (BIG_OK) return this.goServer();
        return void this.ns.send({ t: "full", from: this.id, to: m.from });
      }
      this.ns.send({ t: "here", from: this.id, to: m.from, name: this.name, ck: this.signer.pub, ...(this.hd.wire ? { hs: this.hd.wire } : {}), ...this.proof() });
      this.viaN.add(m.from);
      this.emit("someone-joining", { id: m.from, name, at: +m.at || Date.now() }); // (relays replay old hellos: when it was said)
    } else if (m.t === "here") {
      if (this.srv || this.peers.has(m.from)) return;
      if (typeof m.ck === "string" && /^[0-9a-f]{64}$/.test(m.ck)) this.cks.set(m.from, m.ck);
      // (the host coming back takes the call's choices as they are, then says it's the host now)
      if (m.hs) await this.takeHs(m.hs, this.selfHost);
      if (this.closed || this.srv || this.peers.has(m.from)) return;
      // relays replay recent messages: a newcomer may answer an old hello. Someone already in a locked call
      // connects only to people who were let in (or the host, who proves it)
      if (!(await this.mayCome(m))) return;
      this.viaN.add(m.from);
      // two newcomers at once: only the one with the lower id calls
      if (this.helloSeen.has(m.from) && this.id > m.from) return;
      if (this.peers.size + 1 >= MESH_MAX) return this.emit("full", { max: MESH_MAX });
      this.call(m.from, name);
    } else if (m.t === "locked") {
      // the call is locked: wait to be let in (asking again now and then, for hosts who come later)
      if (m.hs) await this.takeHs(m.hs);
      const st = this.hd.doc;
      if (this.closed || this.srv || this.peers.size || this.waitingN || (st && !st.locked && !m.hs)) return;
      if (st && st.admit.includes(this.id)) return;
      this.waitingN = true;
      this.emit("host", { t: "waiting" });
      clearInterval(this.aloneTimer);
      this.aloneTimer = setInterval(() => !this.peers.size && this.sayHello(), 5000);
    } else if (m.t === "hs") {
      if (!this.srv && m.hs) this.takeHs(m.hs);
    } else if (m.t === "srv") {
      // this call uses a room server now (a passcode, a big call, the relays failing): the same one as the others
      const i = typeof m.url === "string" ? this.servers.indexOf(m.url) : -1;
      // only someone I'm connected to or the host moves the call (safety round 2, J4); the first move too, unless
      // I'm alone here (safety round 3, N2: someone waiting outside could move a locked call to an empty server)
      const said = this.peers.get(m.from);
      const trusted = (said && said.pc && said.pc.connectionState === "connected") || !!(m.hp && (await helloOk(m.hp, m.hsig, this.room, m.from)));
      if (!this.srv) {
        if (this.peers.size && !trusted) return;
        if (i >= 0) this.si = i;
        return this.goServer();
      }
      // they moved to the other server (theirs failed): follow if mine isn't working either
      if (i >= 0 && i !== this.si && trusted && !(this.ws && this.ws.readyState === 1)) {
        this.si = i;
        this.fails = 0;
        this.reconnect();
      }
    } else if (m.t === "full") {
      if (!this.peers.size && !this.fullSaid) {
        this.fullSaid = true;
        this.emit("full", { max: MESH_MAX });
      }
    } else if (m.t === "signal" && this.viaN.has(m.from)) {
      this.onSignal({ t: "signal", from: m.from, data: m.data });
    } else if (m.t === "name" && this.peers.has(m.from)) {
      this.onSignal({ t: "name", id: m.from, name });
    } else if (m.t === "bye") {
      this.knockGone(m.from);
      if (this.viaN.has(m.from) && !this.srv) this.drop(m.from);
    }
  }

  // use our server from now on (keeps every connection already made; the server introduces whoever is missing)
  goServer() {
    if (this.srv || this.closed) return;
    this.srv = true;
    clearInterval(this.aloneTimer);
    if (this.selfHost && this.hd.doc) this.replayHost(false);
    if (this.ns) this.ns.send({ t: "srv", from: this.id, url: this.servers[this.si] });
    this.connectServer();
    if (this.relays != null && NOSTR_OK) this.listen(); // newcomers who look on the relays are sent here
  }

  connectServer() {
    const url = this.servers[this.si];
    let ws;
    try {
      ws = new WebSocket(`${url}/ws/${this.room}`);
    } catch (_) {
      return void setTimeout(() => !this.closed && this.serverFailed(null), 500);
    }
    this.ws = ws;
    let opened = false;
    // a server that doesn't answer in a few seconds counts as down
    const slow = setTimeout(() => {
      if (opened || this.ws !== ws || this.closed) return;
      this.ws = null;
      try {
        ws.close();
      } catch (_) {}
      this.serverFailed(ws);
    }, 6000);
    // heartbeat (APP-RULES 251, from Ronda): a link that looks open but carries nothing (a phone that changed networks)
    // never closes by itself, and nobody new could join. Every 20 s on screen a "ping"; no word back in 8 s and the
    // link is treated as gone, the same way as a close
    let beat = 0, heard = Date.now();
    const pulse = () => {
      clearTimeout(beat);
      beat = setTimeout(() => {
        if (this.closed || this.ws !== ws || ws.readyState !== 1) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return pulse();
        const asked = Date.now();
        try { ws.send("ping"); } catch (_) {}
        beat = setTimeout(() => (heard >= asked ? pulse() : lost()), PONG_MS);
      }, PING_MS);
    };
    const lost = () => {
      clearTimeout(beat);
      ws.onclose = null;
      try { ws.close(); } catch (_) {}
      gone();
    };
    ws.onopen = async () => {
      opened = true;
      clearTimeout(slow);
      heard = Date.now();
      pulse();
      this.tries = 0;
      this.fails = 0;
      // the others in the call (and newcomers looking on the relays) hear which server this call uses now
      if (this.srvUrl && this.srvUrl !== url) {
        if (this.ns) this.ns.send({ t: "srv", from: this.id, url, ...this.proof() });
        this.replayHost(true);
      }
      this.srvUrl = url;
      await this.keysP;
      // both proofs made now, with the time (a server takes them for a few minutes only, safety round 3, N13)
      const at = Date.now();
      let idp = "", hsig = "";
      try {
        idp = await idProof(this.signer.sk, this.room, this.id, at);
        if (this.selfHost) hsig = await helloProof(this.key, this.room, this.id, at);
      } catch (_) {}
      if (this.ws !== ws || ws.readyState !== 1) return;
      this.emit("signal-open");
      this.sendSignal({ t: "hello", id: this.id, ck: this.signer.pub, at, idp, name: this.name, cap: this.kidCap, ...(this.keys ? { pub: this.keys.pub } : {}), ...(this.key ? { ...(this.selfHost ? { hp: this.hpub, hsig } : { key: this.key }), claim: true, ...(this.opts ? { opts: this.opts } : {}) } : {}), ...(this.knock ? { knock: true } : {}), ...(this.pass ? { pass: this.pass } : {}) });
    };
    ws.onmessage = (e) => {
      heard = Date.now();
      if (e.data === "pong") return;
      const m = JSON.parse(e.data);
      // on the server path a handshake comes only from someone the server said is in the call (safety round 2, J10)
      if (m && m.t === "signal" && !this.known.has(m.from) && !this.peers.has(m.from)) return console.warn("juntos: handshake from someone not in the call");
      this.onSignal(m);
    };
    ws.onclose = () => gone();
    const gone = () => {
      clearTimeout(slow);
      clearTimeout(beat);
      if (this.closed || this.ws !== ws) return; // an old link closing after a new one opened
      if (!opened) return this.serverFailed(ws);
      // The signaling link only matters for new handshakes; calls in progress go on.
      this.emit("signal-lost");
      this.lost = (this.lost || 0) + 1;
      const wait = Math.min(15000, 1000 * 2 ** (this.tries = (this.tries || 0) + 1));
      setTimeout(() => !this.closed && this.reconnect(), wait);
    };
  }

  // this server couldn't be reached: the other one at once; when both failed, wait a little longer each time
  serverFailed() {
    if (this.closed) return;
    this.fails++;
    if (this.servers.length > 1) this.si = (this.si + 1) % this.servers.length;
    if (this.fails < this.servers.length) return this.connectServer();
    this.emit("signal-lost");
    const wait = Math.min(15000, 1000 * 2 ** Math.min(4, this.fails - this.servers.length + 1));
    setTimeout(() => !this.closed && this.reconnect(), wait);
  }

  reconnect() {
    // Same identity: connections still up stay as they are; broken ones are called again.
    for (const [id, p] of this.peers) if (p.state === "failed" || p.state === "closed") this.drop(id);
    this.connectServer();
  }

  sendSignal(m) {
    if (m.t === "signal" && this.ns && (this.viaN.has(m.to) || !this.srv)) return this.relaySignal(m);
    if (m.t === "name" && !this.srv && this.ns) return void this.ns.send({ t: "name", from: this.id, name: m.name });
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  // through the relays, network routes (ICE candidates) go out together a moment after they're found
  relaySignal(m) {
    const d = m.data;
    if (!d.ice) return void this.ns.send({ t: "signal", from: this.id, to: m.to, data: d });
    const k = m.to + "|" + d.cid;
    const b = ((this.iceOut ||= new Map()).get(k) || { list: [] });
    this.iceOut.set(k, b);
    b.list.push(d.ice);
    clearTimeout(b.timer);
    b.timer = setTimeout(() => {
      this.iceOut.delete(k);
      this.ns.send({ t: "signal", from: this.id, to: m.to, data: { ices: b.list, cid: d.cid, for: d.for } });
    }, 400);
  }

  onSignal(m) {
    // every name the server passes on is cleaned once, here (safety round 2, J16), whatever the server did
    if (!m || typeof m !== "object") return;
    for (const k of ["name", "by"]) if (k in m) m[k] = cleanName(m[k], 60);
    if (Array.isArray(m.peers)) for (const p of m.peers) if (p && typeof p === "object") p.name = cleanName(p.name, 60);
    if (m.t === "peers") {
      this.admitted = true;
      // the host's lock and passcode from the start go to the other room server too (safety round 2, J4)
      if (this.selfHost && !this.mirrored) {
        this.mirrored = true;
        const q = [];
        if (this.opts && this.opts.lock) q.push({ t: "lock", on: true });
        if (this.pass || (this.opts && this.opts.pass)) q.push({ t: "pass", pass: this.pass || this.opts.pass });
        this.mirror(q);
      }
      for (const c of (this.hostQueue || []).splice(0)) this.sendSignal(c);
      for (const p of m.peers) if (p.host) this.hosts.add(p.id);
      for (const p of m.peers) if (p.role === "host") this.owners.add(p.id);
      for (const p of m.peers) {
        this.known.set(p.id, p.name);
        if (p.pub) this.pubs.set(p.id, p.pub);
      }
      if (m.big) {
        // a big call: no link to everyone; the tree message says whom I link to, the rest come along it
        if (!this.goBig()) return;
        for (const p of m.peers) if (!this.peers.has(p.id)) this.farStub(p.id, p.name);
        return this.emit("joined", { count: m.peers.length });
      }
      for (const p of m.peers) if (!this.peers.has(p.id)) this.call(p.id, p.name);
      this.emit("joined", { count: m.peers.length });
    } else if (m.t === "join") {
      const back = this.peers.get(m.id);
      if (back?.away) {
        back.away = false;
        clearTimeout(back.leaveTimer);
      }
      if (m.host) this.hosts.add(m.id);
      else this.hosts.delete(m.id);
      if (m.role === "host") this.owners.add(m.id);
      this.known.set(m.id, m.name);
      if (m.pub) this.pubs.set(m.id, m.pub);
      if (this.big && !this.peers.has(m.id)) this.farStub(m.id, m.name);
      this.emit("someone-joining", { id: m.id, name: m.name, at: Date.now() });
    } else if (["room", "lock", "knock", "knock-gone", "waiting", "denied", "removed", "ended", "passcode", "pass", "perms", "role"].includes(m.t)) {
      // host controls: who may come in, mute, remove, the passcode (the server checks who is the host)
      // A call that moved here from the relays: whoever the signed document let in (or I'm still linked to) comes
      // straight in, the server already holding the lock (safety round 3, N2)
      // (only a knock whose id the server saw proven by its key: an id alone is no proof, J2)
      if (m.t === "knock" && m.proven === true && this.meHost && typeof m.id === "string" && ((this.hd.doc && this.hd.doc.admit.includes(m.id)) || this.peers.get(m.id)?.pc?.connectionState === "connected")) return void this.sendSignal({ t: "admit", id: m.id });
      if (m.t === "denied" || m.t === "removed" || m.t === "ended" || m.t === "passcode") this.closed = true;
      if (m.t === "pass") this.pass = m.pass || "";
      // what the call had on its server, for moving it to the other one
      if (m.t === "room" || m.t === "lock") this.srvState = { ...this.srvState, locked: !!(m.t === "room" ? m.locked : m.on) };
      if (m.t === "perms") this.srvState = { ...this.srvState, perms: m.perms, talk: m.talk };
      if (m.t === "room") this.meHost = !!m.host;
      if (m.t === "role" && m.id === this.id) this.meHost = !!m.role;
      if (m.t === "role" && m.id !== this.id) {
        if (m.role) this.hosts.add(m.id);
        else this.hosts.delete(m.id);
      }
      this.emit("host", m);
    } else if (m.t === "leave") {
      // The room server lost their link, but our own connection to them still works (a phone changing
      // network): they're still here, and come back to the server in a moment. If they really left, that
      // connection closes too and they're gone at once; if it stays up but they never come back, after 30 s.
      this.known.delete(m.id);
      const p = this.peers.get(m.id);
      if (p && !p.far && !m.removed && p.state === "connected" && p.dc.readyState === "open") {
        p.away = true;
        clearTimeout(p.leaveTimer);
        p.leaveTimer = setTimeout(() => this.peers.get(m.id) === p && p.away && this.drop(m.id), 30000);
        return;
      }
      this.drop(m.id);
    } else if (m.t === "name") {
      const p = this.peers.get(m.id);
      if (p) {
        p.name = cleanName(m.name, 60);
        this.emit("peer", { id: m.id });
      }
    } else if (m.t === "full") {
      this.emit("full", { max: m.max, net: !!m.net, device: !!m.device });
    } else if (m.t === "tree") {
      this.onTree(m);
    } else if (m.t === "signal") {
      // one person's handshake messages are handled in order (an answer or a candidate must not overtake
      // the offer it belongs to); a failure is logged instead of silently leaving a half-made connection
      const q = (this.queues ||= new Map());
      // counts only, kept on this device (tests read them): which handshake messages came from whom
      const c = ((this.sigIn ||= {})[m.from] ||= { offer: 0, answer: 0, ice: 0, done: 0 });
      c[m.data && m.data.sdp ? m.data.sdp.type : "ice"]++;
      // a step on a connection that was closed meanwhile never finishes (that's how the WebRTC spec has it):
      // after a few seconds the next message goes ahead anyway, so it can't hold up everything from this person
      const step = () => Promise.race([this.onPeerSignal(m.from, m.data), new Promise((r) => setTimeout(r, 4000))]);
      const next = (q.get(m.from) || Promise.resolve()).then(step).catch((e) => {
        console.warn("juntos: handshake", m.from, e && e.message);
        this.emit("signal-error", { id: m.from, error: String((e && e.name) || e) });
      });
      q.set(m.from, next.then(() => c.done++));
    }
  }

  peer(id, name) {
    let p = this.peers.get(id);
    if (p && !p.far) return p;
    const was = p;
    // once a relay was needed in this call, new connections include it from the start
    const pc = new RTCPeerConnection({ iceServers: this.relayList ? [...ICE, ...this.relayList] : ICE });
    const dc = pc.createDataChannel("juntos", { negotiated: true, id: 0 });
    // cid: this connection's own id; rcid: the id of their end of it. Every handshake message carries both, so
    // a late answer or candidate meant for an older connection between the same two people is dropped instead
    // of being applied to the new one (which left connections stuck half-made in big calls).
    p = { id, pc, dc, name: name || (was && was.name) || "", stream: was ? was.stream : new MediaStream(), audio: null, video: null, state: "connecting", cid: randomId(), rcid: null };
    this.peers.set(id, p);
    if (this.big) this.mediaChannel(p);
    // No direct connection within a few seconds (mobile networks often block it): try the relay now
    // instead of waiting the half minute a browser takes to give up.
    p.timer = setTimeout(() => p.state !== "connected" && this.viaRelay(p), 6000);
    pc.onicecandidate = (e) => e.candidate && !this.noDirect(p) && this.sendSignal({ t: "signal", to: id, data: { ice: e.candidate, cid: p.cid, for: p.rcid } });
    pc.ontrack = (e) => {
      // a person's own tracks come without a stream; with one, it's someone else's passed on by this person (fwd.js)
      const sid = e.streams && e.streams[0] && e.streams[0].id;
      if (sid) return this.fwd.track(sid, e.track);
      if (!p.stream.getTracks().includes(e.track)) p.stream.addTrack(e.track);
      this.emit("peer", { id });
    };
    // told they left while our connection still worked: once it closes, they're gone
    dc.addEventListener("close", () => (p.away || (this.viaN.has(id) && !this.srv)) && this.peers.get(id) === p && this.drop(id));
    pc.onconnectionstatechange = () => {
      if (this.peers.get(id) !== p) return; // replaced by a newer connection
      p.state = pc.connectionState;
      if (p.away && p.state !== "connected") return this.drop(id);
      clearTimeout(p.blip);
      if (p.state === "connected") {
        p.wasConnected = true;
        clearTimeout(p.timer);
        clearTimeout(p.giveUpTimer);
        p.gaveUp = false;
        p.relaying = false;
        this.tune(p); // the encodings exist now
      } else if (p.state === "failed") {
        if (p.relayTried) this.giveUp(p);
        else this.viaRelay(p);
      } else if (p.state === "disconnected") {
        // a short drop (changing wifi, a tunnel): if it lasts, look for a new route
        p.blip = setTimeout(() => p.state === "disconnected" && p.offerer && pc.restartIce(), 4000);
      }
      this.emit("peer", { id });
    };
    pc.onnegotiationneeded = async () => {
      // (the side that didn't make the connection offers too when it adds someone else's tracks to pass on)
      if (!p.offerer && !p.reneg) return;
      if (pc.signalingState !== "stable") return;
      await pc.setLocalDescription();
      // each offer has its number, and the answer names it: an answer to an earlier offer is never applied to a
      // later one (2026-11-23 big_test: "order of m-lines in answer doesn't match order in offer" when both sides
      // offered at once)
      p.round = (p.round || 0) + 1;
      // the first offer of a connection says so: the other side drops any old, broken one it still holds
      this.sendSignal({ t: "signal", to: id, data: { sdp: pc.localDescription, name: this.name, fresh: p.offerer && !p.offered, cid: p.cid, for: p.rcid, round: p.round } });
      p.offered = true;
    };
    dc.onopen = () => this.emit("channel-open", { id });
    dc.onmessage = (e) => this.onDc(id, e.data, true);
    this.emit("peer", { id });
    return p;
  }

  // a message from someone: on our own connection (direct), or sealed and passed on by a helper (fwd.js)
  onDc(id, data, direct) {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch (_) {
      return;
    }
    // in a big call messages come signed and are passed along the tree
    if (this.big && msg && msg._r) return this.big.onRelay(id, data, msg);
    if (direct && msg && typeof msg.k === "string" && this.fwd.onMsg(id, msg)) return;
    if (msg && msg.k === "_hs") return void (!this.srv && this.takeHs(msg.hs));
    // a passcode only from a host (safety round 3, N10: anyone else could plant a wrong one)
    if (msg && msg.k === "_pass") return void (typeof msg.pass === "string" && !this.srv && this.hosts.has(id) && (this.pass = msg.pass.slice(0, 10)));
    this.emit("message", { from: id, msg });
  }

  // tests only: act as if no direct connection to these names were possible (strict routers on both sides)
  noDirect(p) {
    const n = globalThis.__juntosNoDirect;
    return !!(n && p && n.includes(p.name));
  }

  // ---- host controls without the server ----

  // the host gives a room server the call's choices: moving from the devices' signed document to a server, or
  // from one server to the other (with the passcode then)
  replayHost(withPass) {
    if (!this.key) return;
    const d = this.hd.doc;
    const st = this.srvState || {};
    const perms = (d ? d.perms : st.perms) || {};
    const talk = (d ? d.talk : st.talk) || {};
    const q = [];
    if (d ? d.locked : st.locked) q.push({ t: "lock", on: true });
    if (withPass && this.pass) q.push({ t: "pass", pass: this.pass });
    if (perms.talk === false) q.push({ t: "talk", id: "*", on: false });
    for (const k of ["share", "chat", "caps"]) if (perms[k] === false) q.push({ t: "perm", key: k, on: false });
    for (const [id, on] of Object.entries(talk)) q.push({ t: "talk", id, on });
    for (const id of d ? Object.keys(d.cos) : [...this.hosts].filter((x) => !this.owners.has(x))) q.push({ t: "cohost", id, on: true });
    this.hostQueue = [...q, ...(this.hostQueue || [])];
  }

  async signedHost(cmd) {
    const me = this.selfHost;
    const here = [...this.peers.keys()];
    const T = typeof cmd.id === "string" ? cmd.id : "";
    const w = await this.hd.next(
      (d) => {
        const hostish = (id) => id === d.host || !!d.cos[id];
        if (cmd.t === "_here") d.host = this.id;
        else if (cmd.t === "_fresh"); // the same choices, signed again now (a document is good for a day)
        else if (cmd.t === "lock") {
          d.locked = !!cmd.on;
          // whoever is in now comes straight back after a dropped connection
          if (d.locked) d.admit = [...d.admit, ...here, this.id].slice(-LIST_MAX);
        } else if (cmd.t === "admit-all") d.admit.push(...this.knocking.keys());
        else if (cmd.t === "admit" && T) d.admit.push(T);
        else if (cmd.t === "deny" && T) d.deny.push(T);
        else if (cmd.t === "remove" && T) {
          if (T === d.host || (d.cos[T] && !me)) return false;
          delete d.cos[T];
          d.out.push(T);
          d.admit = d.admit.filter((x) => x !== T);
        } else if (cmd.t === "talk" && T === "*") {
          d.perms.talk = !!cmd.on;
          d.talk = {};
        } else if (cmd.t === "talk" && T) {
          if (hostish(T)) return false;
          delete d.talk[T];
          if (!!cmd.on !== d.perms.talk) d.talk[T] = !!cmd.on;
        } else if (cmd.t === "perm" && ["share", "chat", "caps"].includes(cmd.key)) d.perms[cmd.key] = !!cmd.on;
        else if (cmd.t === "end") d.end = Math.max(Date.now(), d.end + 1);
        else if (cmd.t === "cohost" && T && me) {
          // only the host makes co-hosts: their key for this visit goes in the document
          const pub = this.cks.get(T);
          if (cmd.on && !pub) return false;
          if (cmd.on) d.cos[T] = pub;
          else delete d.cos[T];
        } else return false;
      },
      me ? { hostSk: this.key, name: this.name } : { signer: this.signer, name: this.name },
    );
    if (!w || this.closed) return;
    if (cmd.t === "end") {
      // everyone gets it first, then I go too (leaving closes the links the document travels on)
      this.ns?.send({ t: "hs", from: this.id, hs: w });
      this.broadcast({ k: "_hs", hs: w });
      return void setTimeout(() => this.takeHs(w), 800);
    }
    await this.takeHs(w);
    this.ns?.send({ t: "hs", from: this.id, hs: w });
    this.broadcast({ k: "_hs", hs: w });
  }

  knockGone(id) {
    if (this.knocking.delete(id) && this.meHost) this.emit("host", { t: "knock-gone", id });
  }

  // a host document reached me: keep it if it's valid and newer, and show what changed (as the server would)
  async takeHs(w, same) {
    if (this.srv || this.closed || !w) return;
    const r = await this.hd.take(w, same);
    if (!r || this.closed) return;
    const { prev, doc: d } = r;
    const by = d.name;
    for (const id of prev ? [prev.host, ...Object.keys(prev.cos)] : []) this.hosts.delete(id);
    if (prev) this.owners.delete(prev.host);
    if (d.host && d.host !== this.id) this.owners.add(d.host);
    for (const id of [d.host, ...Object.keys(d.cos)]) if (id && id !== this.id) this.hosts.add(id);
    const wasHost = this.meHost;
    this.meHost = this.selfHost || d.cos[this.id] === this.signer.pub;
    // the host came back (a new id each visit): say who the host is now
    // (after the call's documents stop arriving: the relays replay older ones to a newcomer, in a burst)
    if (this.selfHost && d.host !== this.id) {
      clearTimeout(this.hereTimer);
      this.hereTimer = setTimeout(() => !this.closed && this.hd.doc && this.hd.doc.host !== this.id && this.host({ t: "_here" }), 1500);
    }
    // a host ended the call for everyone (the host too). Not an old end the relays replay to a newcomer: a change
    // that reaches me in the call, or one made after I came
    // (and only an end from the last two minutes: an old one sent again ends nothing, safety round 3, N1)
    if (prev && d.end !== prev.end && Math.abs(Date.now() - d.end) < 120000 && (Date.now() - this.hsAt > 3000 || d.end > this.since)) {
      this.closed = true;
      clearInterval(this.aloneTimer);
      return this.emit("host", { t: "ended", by });
    }
    this.hsAt ||= Date.now();
    if (d.out.includes(this.id) || d.deny.includes(this.id)) {
      if (this.selfHost) return;
      this.closed = true;
      clearInterval(this.aloneTimer);
      return this.emit("host", { t: d.out.includes(this.id) ? "removed" : "denied", by });
    }
    const letIn = this.waitingN && (!d.locked || d.admit.includes(this.id));
    if (letIn) {
      // let in: say hello again, now the others answer, and I call each of them (the hellos I saw while waiting
      // don't count: those people ignored my answers then)
      this.waitingN = false;
      this.helloSeen.clear();
      this.hello();
    }
    if (!this.hsShown || letIn) {
      if (this.waitingN) return; // still waiting
      this.hsShown = true;
      this.emit("host", { t: "room", host: this.meHost, owner: this.selfHost, locked: d.locked, pass: false, serverless: true });
      this.emit("host", { t: "perms", perms: d.perms, talk: d.talk });
      for (const id of Object.keys(d.cos)) if (id !== this.id) this.emit("host", { t: "role", id, role: "co", by });
      return;
    }
    if (prev.locked !== d.locked) this.emit("host", { t: "lock", on: d.locked, by });
    if (JSON.stringify([prev.perms, prev.talk]) !== JSON.stringify([d.perms, d.talk])) this.emit("host", { t: "perms", perms: d.perms, talk: d.talk, by });
    for (const id of new Set([...Object.keys(prev.cos), ...Object.keys(d.cos)]))
      if (!!prev.cos[id] !== !!d.cos[id]) this.emit("host", { t: "role", id, role: d.cos[id] ? "co" : "", by });
    if (!wasHost && this.meHost) for (const [id, name] of this.knocking) this.emit("host", { t: "knock", id, name });
    for (const id of d.out)
      if (!prev.out.includes(id)) {
        this.knockGone(id);
        if (this.peers.has(id)) this.drop(id);
      }
    for (const id of [...d.deny, ...d.admit]) this.knockGone(id);
  }

  // ---- big calls ----

  // the call became (or is) a tree; false on a device that can't take part in one (no WebCodecs)
  goBig() {
    if (this.big) return true;
    if (!BIG_OK || !this.keys) {
      this.emit("full", { max: MESH_MAX });
      this.leave();
      return false;
    }
    this.big = new Big(this);
    // sound and pictures now travel as encoded data along the tree, not on each connection's own tracks
    for (const p of this.peers.values()) {
      p.audio?.sender.replaceTrack(null).catch(() => {});
      p.video?.sender.replaceTrack(null).catch(() => {});
    }
    this.big.setTracks(this.audioTrack, this.videoTrack);
    this.emit("big", {});
    return true;
  }

  // someone in the call I have no connection to: what reaches me from them comes along the tree
  farStub(id, name, stream) {
    const p = { id, far: true, pc: null, dc: { readyState: "far", send() {} }, name: name || "", stream: stream || new MediaStream(), audio: null, video: null, state: "connected", cid: "" };
    this.peers.set(id, p);
    this.emit("peer", { id });
    return p;
  }

  mediaChannel(p) {
    if (p.mc || !p.pc) return;
    // unordered and never re-sent: a late piece of sound is worth nothing
    p.mc = p.pc.createDataChannel("m", { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 });
    p.mc.binaryType = "arraybuffer";
    p.mc.onmessage = (e) => this.big && e.data instanceof ArrayBuffer && this.big.onMedia(p.id, e.data);
  }

  // the server says whom I link to: my parent (I call them) and my children (they call me)
  onTree(m) {
    if (!this.goBig()) return;
    const kids = Array.isArray(m.kids) ? m.kids.filter((k) => typeof k === "string") : [];
    const parent = typeof m.parent === "string" ? m.parent : null;
    const links = new Set(parent ? [parent, ...kids] : kids);
    this.big.links = links;
    this.big.parent = parent;
    for (const [id, name] of this.known) if (!this.peers.has(id)) this.farStub(id, name);
    for (const [id, p] of [...this.peers]) {
      if (p.far || links.has(id)) continue;
      if (!this.known.has(id)) {
        this.drop(id); // they left (the server said so); the connection was only waiting to close
        continue;
      }
      // no longer a link: close it; their own tracks on it go, what comes along the tree stays
      this.forget(p);
      for (const t of p.stream.getTracks()) if (!(t instanceof MediaStreamTrackGenerator)) p.stream.removeTrack(t);
      this.farStub(id, p.name, p.stream);
    }
    // A link with no connection of its own (a helper pair from before the call became a tree, or its "they will call"
    // placeholder) carries no tree sound or pictures, and a helper pair ignores the other side's offer: start it over
    // as a real link (the child calls). 2026-11-24 tree_test: a device and everyone under it heard nobody.
    for (const id of links) {
      const p = this.peers.get(id);
      if (!p || p.far || p.pc) continue;
      this.fwd.drop(id);
      this.forget(p);
      for (const t of p.stream.getTracks()) if (!(t instanceof MediaStreamTrackGenerator)) p.stream.removeTrack(t);
      this.farStub(id, p.name, p.stream);
    }
    if (parent && (!this.peers.has(parent) || this.peers.get(parent).far)) this.call(parent, this.known.get(parent));
    for (const id of links) {
      const p = this.peers.get(id);
      if (p && !p.far) this.mediaChannel(p);
    }
  }

  // A direct connection failed (strict networks, some mobile carriers): try again through a relay.
  // Relay credentials come from our server, which caps how many it gives out a month.
  async viaRelay(p) {
    if (p.relayTried) return;
    p.relayTried = true;
    p.relaying = true;
    this.emit("peer", { id: p.id });
    if (!this.relay) {
      const http = this.signalUrl.replace(/^ws/, "http");
      // 2026-11-24: 8 s at most (a busy server that never answered held every later link's give-up, so the pair never
      // reached a helper), and a failed fetch is asked again by the next link instead of meaning "no relay" all call
      this.relay = fetch(`${http}/turn`, { signal: AbortSignal.timeout(8000) })
        .then((r) => r.json())
        .then((j) => j.iceServers || [])
        .catch(() => {
          this.relay = null;
          return [];
        });
    }
    const got = await this.relay;
    const servers = (Array.isArray(got) ? got : [got]).filter(Boolean);
    if (!servers.length) {
      this.emit("relay-unavailable", { id: p.id });
      return this.giveUp(p);
    }
    this.relayList = servers;
    if (this.peers.get(p.id) !== p || p.state === "connected") return;
    p.pc.setConfiguration({ iceServers: [...ICE, ...servers] });
    if (p.offerer) p.pc.restartIce();
    p.giveUpTimer = setTimeout(() => p.state !== "connected" && this.giveUp(p), 15000);
  }

  giveUp(p) {
    if (this.peers.get(p.id) !== p || p.state === "connected") return;
    // A connection can also stick half-way (one side's checks done, the other's not; seen in big calls
    // with many joining at once): before showing "Try again", the side that called starts a brand-new
    // connection by itself, twice at most. The other side drops its stuck one when the fresh offer arrives.
    // Not when a helper already waits for us: the other side moved to it and drops our fresh offers, and retrying
    // (~21 s each with a relay) outlasted the helper's offer, leaving the pair stuck for good (2026-11-24 big_test).
    const tries = p.autoRetries || 0;
    if (p.offerer && tries < 2 && !this.closed && !this.fwd.waiting(p.id)) {
      this.retry(p.id);
      const q = this.peers.get(p.id);
      if (q) q.autoRetries = tries + 1;
      return;
    }
    p.gaveUp = true;
    p.relaying = false;
    this.emit("peer", { id: p.id });
    if (this.big && p.offerer && this.big.links.has(p.id) && !this.closed) {
      const id = p.id;
      if (id === this.big.parent && tries >= TREE_MOVE_AFTER) this.sendSignal({ t: "tree-move", parent: id });
      p.treeRetry = setTimeout(() => {
        const q = this.peers.get(id);
        if (q !== p || this.closed || !this.big || !this.big.links.has(id) || q.state === "connected") return;
        this.retry(id);
        const n = this.peers.get(id);
        if (n) n.autoRetries = tries + 1;
      }, TREE_RETRY_MS);
      return;
    }
    // no direct way and no relay: someone connected to both of us can pass things on
    this.fwd.need(p);
    this.fwd.gaveUp(p);
  }

  /** "Try again" on someone we couldn't reach: a brand-new connection (with the relay), offered by us. */
  retry(id) {
    const p = this.peers.get(id);
    if (!p) return;
    this.forget(p);
    this.call(id, p.name);
  }

  // close a connection without telling the app the person left (it is being replaced)
  forget(p) {
    clearTimeout(p.leaveTimer);
    clearTimeout(p.timer);
    clearTimeout(p.giveUpTimer);
    clearTimeout(p.treeRetry);
    clearTimeout(p.blip);
    try {
      p.pc.close();
    } catch (_) {}
    if (this.peers.get(p.id) === p) this.peers.delete(p.id);
  }

  // We offer: the newcomer calls everyone already in the room.
  call(id, name) {
    // someone the call's signed document sent out stays out, also after a move to a room server (safety round 3, N2)
    const st = this.hd.doc;
    if (st && (st.out.includes(id) || st.deny.includes(id))) return;
    const p = this.peer(id, name);
    p.offerer = true;
    if (this.big) return;
    p.audio = p.pc.addTransceiver("audio", { direction: "sendrecv" });
    p.video = p.pc.addTransceiver("video", { direction: "sendrecv" });
    if (this.audioTrack && this.route(id)) p.audio.sender.replaceTrack(this.audioTrack);
    if (this.videoTrack && this.route(id)) p.video.sender.replaceTrack(this.videoTrack);
    this.tune(p);
  }

  async onPeerSignal(from, data) {
    if (data && data.fwk) return this.fwd.gotKey(from, data.fwk);
    let p = this.peers.get(from);
    // reached through a helper: their retries of a direct connection stop here (the helper's going ends it)
    if (p && p.via) return;
    if (data && data.ice && this.noDirect(p)) return;
    // someone reached through the tree has no connection with me yet: only an offer starts one
    if (p && !p.pc && !(data.sdp && data.sdp.type === "offer")) return;
    // an offer from another connection of theirs than the one we hold is a new connection too
    const other = !!(p && data.cid && p.rcid && data.cid !== p.rcid);
    if (data.sdp && data.sdp.type === "offer" && (data.fresh || other) && p) {
      // A new connection from them while we still hold an old one: theirs replaces ours (their side of
      // it is gone). Only if both of us are setting up a first connection at the same moment does the
      // lower id win.
      if (p.offerer && !p.wasConnected && p.state !== "failed" && !p.gaveUp && this.id < from) return;
      this.forget(p);
      p = null;
    }
    if (data.sdp && data.sdp.type === "answer") {
      // an answer only belongs to the offer this connection is waiting on
      if (!p || (data.for && data.for !== p.cid) || p.pc.signalingState !== "have-local-offer") return;
      if (data.round !== undefined && data.round !== p.round) return;
    }
    // both of us offered on the same connection at once: the lower id's offer goes ahead, the other side
    // answers it and offers again after (the browser sets its own offer aside when an offer comes in)
    if (data.sdp && data.sdp.type === "offer" && p && p.pc && p.pc.signalingState === "have-local-offer" && this.id < from) return;
    if (data.sdp) {
      if (!p) p = this.peer(from, cleanName(data.name, 60));
      if (data.cid) p.rcid = data.cid;
      if (data.name) p.name = cleanName(data.name, 60);
      await p.pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === "offer") {
        const ts = p.pc.getTransceivers();
        p.audio = ts.find((t) => t.receiver.track.kind === "audio");
        p.video = ts.find((t) => t.receiver.track.kind === "video");
        for (const t of ts) t.direction = "sendrecv";
        if (p.audio && this.audioTrack && this.route(from)) await p.audio.sender.replaceTrack(this.audioTrack);
        if (p.video && this.videoTrack && this.route(from)) await p.video.sender.replaceTrack(this.videoTrack);
        await p.pc.setLocalDescription();
        this.sendSignal({ t: "signal", to: from, data: { sdp: p.pc.localDescription, name: this.name, cid: p.cid, for: p.rcid, round: data.round } });
        this.tune(p);
      }
      for (const c of p.pending || []) if (!c.cid || c.cid === p.rcid) await p.pc.addIceCandidate(c.ice).catch(() => {});
      p.pending = null;
      this.emit("peer", { id: from });
    } else if (data.ices && p) {
      for (const ice of data.ices.slice(0, 50)) await this.onPeerSignal(from, { ice, cid: data.cid, for: data.for });
    } else if (data.ice && p) {
      if ((data.for && data.for !== p.cid) || (data.cid && p.rcid && data.cid !== p.rcid)) return; // for an older connection
      if (!p.pc.remoteDescription) (p.pending ||= []).push(data);
      else await p.pc.addIceCandidate(data.ice).catch(() => {});
    }
  }

  // What my picture costs on each connection. Each extra person shares the same upload, so the bitrate
  // falls as the call grows; on top of that each viewer asks for what their tile needs ("want": high for
  // the big picture, low for a small tile, off when they don't show it), and my own cap (data saver, a weak
  // connection) holds for everyone. Sound always goes first: the network sends it ahead of video.
  tune(p) {
    // only the people I send to count (in a breakout room, the room)
    const n = Math.max(1, [...this.peers.keys()].filter((id) => this.route(id)).length);
    let kbps = n <= 2 ? 1500 : n <= 4 ? 800 : n <= 7 ? 450 : n <= 12 ? 250 : 150;
    let h = 720;
    let fps = 30;
    const cap = this.cap;
    if (cap) {
      kbps = Math.min(kbps, cap.kbps);
      h = Math.min(h, cap.h);
      fps = Math.min(fps, cap.fps);
    }
    // until the viewer says what they need: full picture in a small call; none in a big one, where most
    // pictures are names (the video cap), so joining doesn't start a burst of full-size videos to everyone
    const want = p.want || (n > VIDEO_CAP ? "off" : "high");
    if (want === "mid") {
      kbps = Math.min(kbps, 500);
      h = Math.min(h, 360);
    }
    if (want === "low") {
      kbps = Math.min(kbps, 200);
      h = Math.min(h, 180);
      fps = Math.min(fps, 15);
    }
    const a = p.audio && p.audio.sender;
    if (a && a.getParameters) {
      setParams(a, (ap) => {
        if (!ap.encodings || !ap.encodings.length) return false;
        ap.encodings[0].priority = "high";
        ap.encodings[0].networkPriority = "high";
      });
    }
    const s = p.video && p.video.sender;
    if (!s || !s.getParameters) return;
    const src = (this.videoTrack && this.videoTrack.getSettings && this.videoTrack.getSettings().height) || 720;
    const scale = Math.max(1, src / h);
    p.sent = { want, kbps, h: Math.round(src / scale), fps };
    setParams(s, (params) => {
      // (none yet before the first handshake ends: adding one is refused; tune() runs again once connected)
      if (!params.encodings || !params.encodings.length) return false;
      const e = params.encodings[0];
      e.active = want !== "off";
      e.maxBitrate = kbps * 1000;
      e.scaleResolutionDownBy = scale;
      e.maxFramerate = fps;
      e.priority = "low";
      e.networkPriority = "low";
    });
  }

  /** A viewer told me what they need from my picture: "high" | "mid" | "low" | "off". */
  setWant(id, want) {
    const p = this.peers.get(id);
    if (!p || !["high", "mid", "low", "off"].includes(want) || p.want === want) return;
    p.want = want;
    this.tune(p);
  }

  /** My own limit for every connection ({ kbps, h, fps }, or null for none). */
  setCap(cap) {
    const same = JSON.stringify(cap || null) === JSON.stringify(this.cap || null);
    this.cap = cap || null;
    if (!same) this.retune();
  }

  retune() {
    for (const p of this.peers.values()) this.tune(p);
  }

  drop(id) {
    const p = this.peers.get(id);
    if (!p) return;
    this.forget(p);
    // I passed things on for them, or they did for me
    this.fwd.gone(id);
    for (const q of [...this.peers.values()]) if (q.via === id) this.fwd.off(id, q.id);
    this.big?.drop(id);
    this.emit("left", { id, name: p.name });
    this.retune();
  }

  async setTracks(audio, video) {
    this.audioTrack = audio || null;
    this.videoTrack = video || null;
    if (this.big) return this.big.setTracks(this.audioTrack, this.videoTrack);
    for (const p of this.peers.values()) {
      const to = this.route(p.id);
      if (p.audio) await p.audio.sender.replaceTrack(to ? this.audioTrack : null).catch(() => {});
      if (p.video) await p.video.sender.replaceTrack(to ? this.videoTrack : null).catch(() => {});
    }
    this.retune();
  }

  // the rooms changed: send my sound and picture again only to whom route() allows
  reroute() {
    if (this.big) return this.big.rekey();
    return this.setTracks(this.audioTrack, this.videoTrack);
  }

  setName(name) {
    this.name = name;
    this.sendSignal({ t: "name", name });
  }

  broadcast(msg) {
    if (this.big) return this.big.post(msg);
    const s = JSON.stringify(msg);
    for (const p of this.peers.values()) if (p.dc.readyState === "open") p.dc.send(s);
  }

  // only to the people in my room (chat, captions, hands, reactions in a breakout room)
  roomcast(msg) {
    if (this.big) return this.big.post(msg, null, true);
    const s = JSON.stringify(msg);
    for (const p of this.peers.values()) if (p.dc.readyState === "open" && this.route(p.id)) p.dc.send(s);
  }

  sendTo(id, msg) {
    // a big call sends only the pictures on stage, at one size: no per-viewer picture requests
    if (this.big) return msg && msg.k === "want" ? undefined : this.big.post(msg, id);
    const p = this.peers.get(id);
    if (p && p.dc.readyState === "open") p.dc.send(JSON.stringify(msg));
  }

  // host commands: { t: "lock", on } / { t: "admit" | "deny" | "remove", id } / { t: "admit-all" } / { t: "mute", id | "*" } /
  // { t: "pass", pass } (empty: no passcode)
  // The lock and the passcode, sent also to the room server(s) this call isn't on (all of them when a passcode moves a
  // call from the relays), on a short link of their own, so a call that moves there finds them (safety round 2, J4). Host only: the
  // server checks the host's proof; a co-host's change stays on the server in use.
  async mirror(cmds) {
    if (!this.selfHost || !cmds.length) return;
    const here = this.srv ? this.servers[this.si] : null;
    for (const url of this.servers)
      if (url !== here)
        try {
          const hello = await hostHello(this.key, this.room, { ctl: cmds });
          const ws = new WebSocket(`${url}/ws/${this.room}`);
          ws.onopen = () => ws.send(JSON.stringify(hello));
          ws.onmessage = () => ws.close();
          setTimeout(() => ws.close(), 15000);
        } catch (_) {}
  }

  host(cmd) {
    // the lock goes to the room servers too, also from a call on the relays: a call moved there finds it locked
    // (safety round 3, N2)
    if (cmd.t === "lock") this.mirror([{ t: "lock", on: !!cmd.on }]);
    if (cmd.t === "pass") this.mirror([{ t: "pass", pass: cmd.pass || "" }]);
    // a call without the server whose code proves its host: the devices keep the signed choices
    if (!this.srv && this.canSign && this.hd.doc && cmd.t !== "pass") return void this.signedHost(cmd);
    // a passcode moves the call to a room server: the people already in it get it first (the server would refuse
    // whoever gets there after it is set; the server gives it to everyone in the call anyway)
    if (!this.srv && cmd.t === "pass" && cmd.pass) this.broadcast({ k: "_pass", pass: cmd.pass });
    // host controls need the server: the call moves to it (once), and the command goes when the link is up
    if (!this.srv) this.goServer();
    if (this.ws && this.ws.readyState === 1 && this.admitted) return this.sendSignal(cmd);
    (this.hostQueue ||= []).push(cmd);
  }

  leave() {
    if (this.ns && !this.srv) this.ns.send({ t: "bye", from: this.id }).finally(() => this.ns.close());
    else this.ns?.close();
    clearInterval(this.aloneTimer);
    clearInterval(this.freshTimer);
    this.closed = true;
    for (const id of [...this.peers.keys()]) this.drop(id);
    this.big?.close();
    try {
      this.ws.close();
    } catch (_) {}
  }
}
