// The Themis replay page: plays back one simulation run (sim/runs/<run>/replay.html).
// Everything is in Gazebo's world frame (ENU: x east, y north, z up, metres) and on
// the simulation clock (seconds). The data comes from themis_sim/replay.py.
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const DATA = JSON.parse($("replay-data").textContent);
  const COLOURS = { truth: 0x4cc3ff, px4: 0xffb547, cmd: 0xff6bd5, nose: 0xff8a3c, floor: 0x15191e };
  const CSS = { truth: "#4cc3ff", px4: "#ffb547", cmd: "#ff6bd5", grid: "rgba(255,255,255,0.07)", dim: "#68707a" };
  const SPEEDS = [0.1, 0.25, 0.5, 1, 2, 4];
  const ARROW_M_PER_MPS = 0.6; // a velocity arrow is 0.6 m long per 1 m/s

  function fail(msg) {
    const e = $("error");
    e.hidden = false;
    e.textContent = msg;
  }
  if (typeof THREE === "undefined") return fail("The replay could not load its 3-D library.");

  // ---------------------------------------------------------------- data
  function bytesOf(b64) {
    const bin = atob(b64 || "");
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }
  const f32 = (b64) => new Float32Array(bytesOf(b64));
  // Largest i with t[i] <= x (0 if x is before the first sample).
  function lower(t, x) {
    let lo = 0, hi = t.length - 1;
    if (hi < 0 || x <= t[0]) return 0;
    if (x >= t[hi]) return hi;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (t[mid] <= x) lo = mid; else hi = mid;
    }
    return lo;
  }
  // Linear interpolation of a `dim`-vector series at time x, into out. NaN stays NaN.
  function interp(t, v, dim, x, out) {
    const n = t.length;
    if (!n) { out.fill(NaN); return out; }
    const i = lower(t, x), j = Math.min(i + 1, n - 1);
    const span = t[j] - t[i], a = span > 0 ? Math.min(Math.max((x - t[i]) / span, 0), 1) : 0;
    for (let k = 0; k < dim; k++) out[k] = v[i * dim + k] * (1 - a) + v[j * dim + k] * a;
    return out;
  }
  // The latest value at or before x (setpoints hold until the next one).
  function hold(t, v, dim, x, out) {
    if (!t.length || x < t[0]) { out.fill(NaN); return out; }
    const i = lower(t, x);
    for (let k = 0; k < dim; k++) out[k] = v[i * dim + k];
    return out;
  }

  const drones = DATA.drones.map((d) => {
    const t = f32(d.t), pos = f32(d.pos), quat = f32(d.quat), n = t.length;
    // True velocity: central difference over +-2 samples (40 ms at 50 Hz).
    const vel = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 2), b = Math.min(n - 1, i + 2), dt = t[b] - t[a];
      for (let k = 0; k < 3; k++) vel[i * 3 + k] = dt > 0 ? (pos[b * 3 + k] - pos[a * 3 + k]) / dt : 0;
    }
    const out = { name: d.name, t, pos, quat, vel, px4: null, events: [], sens: null };
    if (d.sensors) {
      // Each sensor as PX4 received it (its own times) and the truth (at the track's times).
      const s = d.sensors, sens = {};
      if (s.range) sens.range = { t: f32(s.range.t), r: f32(s.range.r), truth: f32(s.range.truth), stats: s.range.stats };
      if (s.flow) sens.flow = { t: f32(s.flow.t), v: f32(s.flow.v), q: f32(s.flow.quality), truth: f32(s.flow.truth), stats: s.flow.stats };
      if (s.gyro) sens.gyro = { t: f32(s.gyro.t), w: f32(s.gyro.w), truth: f32(s.gyro.truth), stats: s.gyro.stats };
      if (Object.keys(sens).length) out.sens = sens;
    }
    if (d.px4) {
      const p = d.px4, px4 = {};
      if (p.estimate) px4.est = { t: f32(p.estimate.t), pos: f32(p.estimate.pos), anchor_t: p.estimate.anchor_t };
      if (p.height) px4.height = { t: f32(p.height.t), h: f32(p.height.h) };
      if (p.setpoint) px4.sp = { t: f32(p.setpoint.t), vel: f32(p.setpoint.vel) };
      px4.clock = p.clock_check;
      out.px4 = px4;
      out.events = (p.events || []).map((e) => Object.assign({ drone: d.name }, e));
    }
    return out;
  });
  if (!drones.length || !drones[0].t.length) return fail("This replay holds no recorded poses.");
  const T0 = DATA.t0, T1 = DATA.t1;
  const events = drones.flatMap((d) => d.events).filter((e) => e.t >= T0 - 1 && e.t <= T1 + 1).sort((a, b) => a.t - b.t);
  const lead = drones[0];
  // The lead drone's cameras: a few frames a second, each with the world's outlines
  // projected into it from the true pose at that frame's time (replay_sensors.py).
  const cams = (DATA.cameras || []).map((c) => ({
    name: c.name, label: c.label, short: (c.label || c.name).split(" ")[0], t: f32(c.t), frames: c.frames || [],
    size: c.size || [320, 240], src: c.source_size, keptHz: c.kept_hz, every: c.page_every || 1, error: c.error,
    off: f32(c.outline_offsets), seg: f32(c.outlines),
  })).filter((c) => c.t.length && c.frames.length === c.t.length);

  // ---------------------------------------------------------------- 3-D scene
  const canvas = $("view");
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  } catch (err) {
    return fail("This browser cannot show 3-D (WebGL is off or unavailable).");
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0d10);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.02, 300);
  camera.up.set(0, 0, 1);
  const controls = new THREE.OrbitControls(camera, canvas);
  // No damping: the view moves only while a finger or a mouse button is down, and stops
  // dead when it lifts. (Damping adds a glide after every orbit, pan and pinch.)
  controls.enableDamping = false;
  controls.minDistance = 0.3;
  controls.maxDistance = 80;
  controls.maxPolarAngle = Math.PI * 0.495; // never below the floor
  controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

  scene.add(new THREE.HemisphereLight(0xffffff, 0x2a2e34, 1.7));
  const sun = new THREE.DirectionalLight(0xffffff, 1.5);
  sun.position.set(3, -4, 8);
  scene.add(sun);

  const colour = (rgba) => new THREE.Color().setRGB(rgba[0], rgba[1], rgba[2], THREE.SRGBColorSpace);

  function makeItem(it) {
    let geom;
    if (it.kind === "box") geom = new THREE.BoxGeometry(it.size[0], it.size[1], it.size[2]);
    else if (it.kind === "cylinder") geom = new THREE.CylinderGeometry(it.radius, it.radius, it.length, 28).rotateX(Math.PI / 2);
    else if (it.kind === "sphere") geom = new THREE.SphereGeometry(it.radius, 20, 14);
    else if (it.kind === "mesh" && it._geom) geom = it._geom; // one drone mesh, shared by every drone
    else if (it.kind === "mesh") {
      geom = new THREE.BufferGeometry();
      if (it.vertices_b64) { // packed (replay.py _glb_items): int16 steps, uint16/32 indices
        const q = new Int16Array(bytesOf(it.vertices_b64));
        geom.setAttribute("position", new THREE.BufferAttribute(Float32Array.from(q, (v) => v * it.step), 3));
        const idx = bytesOf(it.triangles_b64);
        geom.setIndex(new THREE.BufferAttribute(it.index_bytes === 4 ? new Uint32Array(idx) : new Uint16Array(idx), 1));
      } else {
        geom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(it.vertices), 3));
        geom.setIndex(it.triangles);
      }
      geom.computeVertexNormals();
      it._geom = geom;
    } else return null;
    let obj;
    if (it.ghost) {
      obj = new THREE.LineSegments(new THREE.EdgesGeometry(geom),
        new THREE.LineBasicMaterial({ color: colour(it.colour), transparent: true, opacity: 0.35 }));
    } else {
      const floor = !!it.floor, a = it.colour[3];
      obj = new THREE.Mesh(geom, new THREE.MeshStandardMaterial({
        color: floor ? new THREE.Color(COLOURS.floor) : colour(it.colour),
        roughness: 0.85, metalness: 0, transparent: a < 1, opacity: a, side: THREE.DoubleSide, flatShading: !!it.flat,
        // the floor sits a hair behind what lies on it (tape is 1 mm thick)
        polygonOffset: floor, polygonOffsetFactor: floor ? 2 : 0, polygonOffsetUnits: floor ? 2 : 0,
      }));
    }
    obj.position.set(it.position[0], it.position[1], it.position[2]);
    obj.quaternion.set(it.quaternion[0], it.quaternion[1], it.quaternion[2], it.quaternion[3]);
    return obj;
  }

  const world = new THREE.Group();
  DATA.scene.items.forEach((it) => { const o = makeItem(it); if (o) world.add(o); });
  scene.add(world);
  const [fx0, fy0, fx1, fy1] = DATA.scene.floor;
  const span = Math.max(fx1 - fx0, fy1 - fy0, 2);
  const centre = new THREE.Vector3((fx0 + fx1) / 2, (fy0 + fy1) / 2, 0);
  const grid = new THREE.GridHelper(Math.ceil(span), Math.ceil(span), 0x39414b, 0x262b32);
  grid.rotation.x = Math.PI / 2; // GridHelper lies in x-z; the world's floor is x-y
  grid.position.set(centre.x, centre.y, 0.0003);
  scene.add(grid);

  // A line through points, broken wherever a point is NaN; drawn up to a time.
  function pathLine(t, pos, colourHex, opacity) {
    const segs = [], segT = [];
    for (let i = 1; i < t.length; i++) {
      const a = (i - 1) * 3, b = i * 3;
      if ([pos[a], pos[a + 1], pos[a + 2], pos[b], pos[b + 1], pos[b + 2]].some(Number.isNaN)) continue;
      segs.push(pos[a], pos[a + 1], pos[a + 2], pos[b], pos[b + 1], pos[b + 2]);
      segT.push(t[i]);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(segs), 3));
    const line = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: colourHex, transparent: opacity < 1, opacity }));
    line.frustumCulled = false;
    line.userData.segT = Float32Array.from(segT);
    return line;
  }
  function showUpTo(line, x) {
    const st = line.userData.segT;
    const n = st.length && x >= st[0] ? lower(st, x) + 1 : 0;
    line.geometry.setDrawRange(0, n * 2);
  }

  function arrow(hex) {
    const a = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), new THREE.Vector3(), 0.1, hex, 0.06, 0.04);
    a.visible = false;
    return a;
  }

  const layers = {
    path: { label: "True path so far", colour: CSS.truth, on: true, objs: [] },
    future: { label: "Whole path (faint)", colour: CSS.truth, on: true, objs: [] },
    estimate: { label: "PX4 position estimate", colour: CSS.px4, on: true, objs: [] },
    velocity: { label: "Velocity: true and commanded", colour: CSS.cmd, on: true, objs: [] },
    shadow: { label: "Drop line and floor ring", colour: "#ffffff", on: true, objs: [] },
    beam: { label: "Range finder's beam, as long as its reading", colour: CSS.px4, on: true, objs: [] },
  };

  drones.forEach((d) => {
    const body = new THREE.Group();
    DATA.drone_model.forEach((it) => { const o = makeItem(it); if (o) body.add(o); });
    // A nose tick along body +x, so the heading reads from any distance.
    const nose = new THREE.BufferGeometry();
    nose.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0.07, 0, 0.02, 0.2, 0, 0.02]), 3));
    body.add(new THREE.Line(nose, new THREE.LineBasicMaterial({ color: COLOURS.nose })));
    scene.add(body);
    d.body = body;
    if (DATA.lidar && d.sens && d.sens.range) {
      // The range finder's beam, in the body frame: from the sensor along its axis, as
      // long as PX4's reading. Ending above or below the floor is the reading's error.
      const L = DATA.lidar, group = new THREE.Group();
      group.position.set(L.pos[0], L.pos[1], L.pos[2]);
      group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(L.dir[0], L.dir[1], L.dir[2]).normalize());
      const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, 1, 8).translate(0, 0.5, 0),
        new THREE.MeshBasicMaterial({ color: COLOURS.px4, transparent: true, opacity: 0.8 }));
      const tip = new THREE.Mesh(new THREE.SphereGeometry(0.012, 12, 8), new THREE.MeshBasicMaterial({ color: COLOURS.px4 }));
      group.add(rod, tip);
      body.add(group);
      d.beam = { group, rod, tip };
      layers.beam.objs.push(group);
    }

    d.future = pathLine(d.t, d.pos, COLOURS.truth, 0.16);
    d.future.geometry.setDrawRange(0, Infinity);
    d.path = pathLine(d.t, d.pos, COLOURS.truth, 0.95);
    scene.add(d.future, d.path);
    layers.future.objs.push(d.future);
    layers.path.objs.push(d.path);

    const ring = new THREE.Mesh(new THREE.RingGeometry(0.12, 0.145, 40),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45, depthWrite: false }));
    const dropG = new THREE.BufferGeometry();
    dropG.setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3));
    const drop = new THREE.Line(dropG, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.35 }));
    drop.frustumCulled = false;
    scene.add(ring, drop);
    d.ring = ring;
    d.drop = drop;
    layers.shadow.objs.push(ring, drop);

    d.vTrue = arrow(COLOURS.truth);
    scene.add(d.vTrue);
    layers.velocity.objs.push(d.vTrue);
    if (d.px4 && d.px4.sp) {
      d.vCmd = arrow(COLOURS.cmd);
      scene.add(d.vCmd);
      layers.velocity.objs.push(d.vCmd);
    }
    if (d.px4 && d.px4.est) {
      d.estPath = pathLine(d.px4.est.t, d.px4.est.pos, COLOURS.px4, 0.9);
      d.estDot = new THREE.Mesh(new THREE.SphereGeometry(0.014, 12, 8), new THREE.MeshBasicMaterial({ color: COLOURS.px4 }));
      const gapG = new THREE.BufferGeometry();
      gapG.setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3));
      d.estGap = new THREE.Line(gapG, new THREE.LineBasicMaterial({ color: COLOURS.px4, transparent: true, opacity: 0.6 }));
      d.estGap.frustumCulled = false;
      scene.add(d.estPath, d.estDot, d.estGap);
      layers.estimate.objs.push(d.estPath, d.estDot, d.estGap);
    }
  });
  if (!drones.some((d) => d.px4 && d.px4.est)) delete layers.estimate;
  if (!layers.beam.objs.length) delete layers.beam;

  // ---------------------------------------------------------------- state
  const firstArm = events.find((e) => e.kind === "arming" && e.text === "armed");
  let t = firstArm ? Math.max(T0, firstArm.t - 1.5) : T0; // skip PX4's start-up, keep it on the timeline
  let playing = true, speedIdx = SPEEDS.indexOf(1), follow = true, dirty = true;
  const tmp1 = new Float32Array(1), tmp3 = new Float32Array(3), tmp4 = new Float32Array(4), q = new THREE.Quaternion(), v3 = new THREE.Vector3();
  const lastFollow = new THREE.Vector3();

  function dronePos(d, x, out) { return interp(d.t, d.pos, 3, x, out); }

  function update(x) {
    drones.forEach((d) => {
      const p = dronePos(d, x, tmp3);
      d.body.position.set(p[0], p[1], p[2]);
      // nlerp between the two nearest samples (they are 20 ms apart)
      const i = lower(d.t, x), j = Math.min(i + 1, d.t.length - 1), span_ = d.t[j] - d.t[i];
      const a = span_ > 0 ? Math.min(Math.max((x - d.t[i]) / span_, 0), 1) : 0;
      q.set(d.quat[i * 4], d.quat[i * 4 + 1], d.quat[i * 4 + 2], d.quat[i * 4 + 3]);
      const q2 = new THREE.Quaternion(d.quat[j * 4], d.quat[j * 4 + 1], d.quat[j * 4 + 2], d.quat[j * 4 + 3]);
      d.body.quaternion.copy(q.slerp(q2, a));
      showUpTo(d.path, x);
      d.ring.position.set(p[0], p[1], 0.002);
      const dp = d.drop.geometry.attributes.position;
      dp.setXYZ(0, p[0], p[1], 0.002); dp.setXYZ(1, p[0], p[1], p[2]); dp.needsUpdate = true;

      const v = interp(d.t, d.vel, 3, x, tmp4.subarray(0, 3));
      setArrow(d.vTrue, p, v);
      // PX4 logs setpoints while disarmed too, but nothing flies them then.
      if (d.vCmd) {
        if (stateAt(x, d).armed) setArrow(d.vCmd, p, hold(d.px4.sp.t, d.px4.sp.vel, 3, x, new Float32Array(3)));
        else d.vCmd.visible = false;
      }
      if (d.estPath) {
        showUpTo(d.estPath, x);
        const e = interp(d.px4.est.t, d.px4.est.pos, 3, x, new Float32Array(3));
        const ok = x >= d.px4.est.t[0] && !e.some(Number.isNaN);
        d.estDot.visible = ok && layers.estimate.on;
        d.estGap.visible = ok && layers.estimate.on;
        if (ok) {
          d.estDot.position.set(e[0], e[1], e[2]);
          const gp = d.estGap.geometry.attributes.position;
          gp.setXYZ(0, e[0], e[1], e[2]); gp.setXYZ(1, p[0], p[1], p[2]); gp.needsUpdate = true;
        }
      }
      if (d.beam) {
        const R = d.sens.range, r = x >= R.t[0] - 0.05 ? interp(R.t, R.r, 1, x, tmp1)[0] : NaN;
        const ok = layers.beam.on && Number.isFinite(r) && r > 0.005;
        d.beam.group.visible = ok;
        if (ok) { d.beam.rod.scale.set(1, r, 1); d.beam.tip.position.set(0, r, 0); }
      }
    });
    updateCamera(x);
    if (follow) {
      const p = lead.body.position;
      v3.subVectors(p, lastFollow);
      controls.target.add(v3);
      camera.position.add(v3);
      lastFollow.copy(p);
    }
    updateHud(x);
    dirty = true;
  }

  function setArrow(a, p, v) {
    const sp = Math.hypot(v[0], v[1], v[2]);
    a.visible = layers.velocity.on && Number.isFinite(sp) && sp > 0.03;
    if (!a.visible) return;
    a.position.set(p[0], p[1], p[2]);
    a.setDirection(v3.set(v[0] / sp, v[1] / sp, v[2] / sp));
    const len = Math.max(sp * ARROW_M_PER_MPS, 0.08);
    a.setLength(len, Math.min(0.07, len * 0.35), Math.min(0.045, len * 0.22));
  }

  // ---------------------------------------------------------------- readouts
  const fmt = (x, d = 2) => (Number.isFinite(x) ? (Math.abs(x) < 0.5 * 10 ** -d ? 0 : x).toFixed(d) : "–");
  // The latest finite sample at or before x, if under maxAge old (flow skips its quality-0 samples).
  function recent(tArr, v, dim, x, out, maxAge = 0.15) {
    out.fill(NaN);
    if (!tArr.length || x < tArr[0]) return out;
    for (let i = lower(tArr, x), n = 0; i >= 0 && n < 12 && x - tArr[i] <= maxAge; i--, n++) {
      let ok = true;
      for (let k = 0; k < dim; k++) if (!Number.isFinite(v[i * dim + k])) { ok = false; break; }
      if (ok) { for (let k = 0; k < dim; k++) out[k] = v[i * dim + k]; return out; }
    }
    return out;
  }
  // The plotted sensor's reading at x, next to the truth.
  function sensorReadout(x) {
    const s = lead.sens;
    if (!s || plotKey === "flight") return "";
    const truthAt = (arr, dim) => interp(lead.t, arr, dim, x, new Float32Array(dim));
    if (plotKey === "range" && s.range) {
      const r = recent(s.range.t, s.range.r, 1, x, new Float32Array(1))[0], rt = truthAt(s.range.truth, 1)[0];
      return `range <span class="c-px4">${fmt(r, 3)} m</span> · <span class="c-truth">true ${fmt(rt, 3)} m</span>`;
    }
    if (plotKey === "flow" && s.flow) {
      const v = recent(s.flow.t, s.flow.v, 2, x, new Float32Array(2)), vt = truthAt(s.flow.truth, 2);
      return `flow <span class="c-px4">${fmt(v[0])}, ${fmt(v[1])}</span> · <span class="c-truth">true ${fmt(vt[0])}, ${fmt(vt[1])}</span> <span class="c-dim">m/s fwd, right</span>`;
    }
    if (plotKey === "gyro" && s.gyro) {
      const w = recent(s.gyro.t, s.gyro.w, 3, x, new Float32Array(3)), wt = truthAt(s.gyro.truth, 3);
      const f = (a) => Array.from(a, (z) => fmt(z * DEG, 0)).join(", ");
      return `gyro <span class="c-px4">${f(w)}</span> · <span class="c-truth">true ${f(wt)}</span> <span class="c-dim">°/s r, p, y</span>`;
    }
    return "";
  }
  function stateAt(x, d) {
    let mode = null, armed = null, failsafe = false;
    for (const e of d.events) {
      if (e.t > x) break;
      if (e.kind === "mode") mode = e.text;
      else if (e.kind === "arming") armed = e.text === "armed";
      else if (e.kind === "failsafe") failsafe = e.text === "failsafe on";
    }
    return { mode, armed, failsafe };
  }
  function updateHud(x) {
    const d = lead;
    $("r-time").textContent = `t ${fmt(x, 2)} s`;
    const s = stateAt(x, d);
    $("r-state").innerHTML = d.px4
      ? `<span class="c-dim">PX4</span> ${s.mode || "–"} · ${s.armed ? '<span class="c-ok">armed</span>' : "disarmed"}${s.failsafe ? ' · <span class="c-bad">failsafe</span>' : ""}`
      : "";
    const p = dronePos(d, x, new Float32Array(3));
    const hTrue = p[2] + DATA.com_z;
    let h = `height <span class="c-truth">${fmt(hTrue)} m</span>`;
    if (d.px4 && d.px4.height) h += ` · <span class="c-px4">PX4 ${fmt(interp(d.px4.height.t, d.px4.height.h, 1, x, new Float32Array(1))[0])} m</span>`;
    $("r-height").innerHTML = h;
    const v = interp(d.t, d.vel, 3, x, new Float32Array(3));
    const climb = (vz) => (Math.abs(vz) < 0.005 ? "" : ` ${vz > 0 ? "↑" : "↓"}${fmt(Math.abs(vz))}`);
    let sp = `v <span class="c-truth">${fmt(Math.hypot(v[0], v[1]))}${climb(v[2])} m/s</span>`;
    if (d.px4 && d.px4.sp && s.armed) {
      const c = hold(d.px4.sp.t, d.px4.sp.vel, 3, x, new Float32Array(3));
      if (Number.isFinite(c[0])) sp += ` · <span class="c-cmd">cmd ${fmt(Math.hypot(c[0], c[1]))}${climb(c[2])}</span>`;
    }
    $("r-speed").innerHTML = sp;
    if (d.px4 && d.px4.est && x >= d.px4.est.t[0]) {
      const e = interp(d.px4.est.t, d.px4.est.pos, 3, x, new Float32Array(3));
      const gap = Math.hypot(e[0] - p[0], e[1] - p[1], e[2] - p[2]);
      $("r-est").innerHTML = Number.isFinite(gap) ? `<span class="c-px4">estimate off by ${fmt(gap * 100, 1)} cm</span>` : "";
    } else $("r-est").textContent = "";
    $("r-sensor").innerHTML = sensorReadout(x);
  }

  // ---------------------------------------------------------------- views
  function frameDrone() {
    const d = lead, p = dronePos(d, t, new Float32Array(3));
    const i = lower(d.t, t);
    q.set(d.quat[i * 4], d.quat[i * 4 + 1], d.quat[i * 4 + 2], d.quat[i * 4 + 3]);
    const fwd = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
    fwd.z = 0;
    if (fwd.lengthSq() < 1e-6) fwd.set(1, 0, 0);
    fwd.normalize();
    controls.target.set(p[0], p[1], p[2]);
    camera.position.set(p[0] - fwd.x * 1.7 + fwd.y * 0.6, p[1] - fwd.y * 1.7 - fwd.x * 0.6, p[2] + 0.9);
    lastFollow.set(p[0], p[1], p[2]);
  }
  function setFollow(on) {
    follow = on;
    const b = $("b-follow");
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
    if (on) {
      const p = lead.body.position;
      v3.subVectors(p, controls.target);
      controls.target.add(v3);
      camera.position.add(v3);
      lastFollow.copy(p);
    }
    dirty = true;
  }
  // The box around every drone's whole path and every object in the world but the floor.
  const box = (() => {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    const add = (x, y) => { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); };
    drones.forEach((d) => { for (let i = 0; i < d.t.length; i++) add(d.pos[i * 3], d.pos[i * 3 + 1]); });
    DATA.scene.items.forEach((it) => { if (!it.floor) add(it.position[0], it.position[1]); });
    return b;
  })();
  function wide() {
    setFollow(false);
    const cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2;
    const w = Math.max(box[2] - box[0], 1) + 1.5, h = Math.max(box[3] - box[1], 1) + 1.5;
    const aspect = camera.aspect, tall = aspect < 1;
    // On a tall screen look along the longer side, so it runs into the distance;
    // on a wide one look across it.
    const alongX = (w >= h) === tall;
    const across = alongX ? h : w, deep = alongX ? w : h;
    const fit = Math.max(across / Math.min(aspect, 1.6), deep * 0.55);
    const dist = 0.6 * fit / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    controls.target.set(cx, cy, 0.5);
    if (alongX) camera.position.set(cx - dist * 0.82, cy - dist * 0.12, dist * 0.55);
    else camera.position.set(cx - dist * 0.12, cy - dist * 0.82, dist * 0.55);
    dirty = true;
  }
  function top() {
    setFollow(false);
    controls.target.set(centre.x, centre.y, 0);
    camera.position.set(centre.x, centre.y - 0.01, span * 1.05);
    dirty = true;
  }

  // ---------------------------------------------------------------- timeline chart
  const chart = $("chart");
  const cctx = chart.getContext("2d");
  let chartBg = null, chartW = 0, chartH = 0, chartDpr = 1;
  const PAD_L = 4, PAD_R = 4;
  const tx = (x) => PAD_L + ((x - T0) / Math.max(T1 - T0, 1e-6)) * (chartW - PAD_L - PAD_R);
  const xt = (px) => T0 + ((px - PAD_L) / Math.max(chartW - PAD_L - PAD_R, 1)) * (T1 - T0);

  function series(tArr, valueAt, n) {
    const pts = [];
    for (let i = 0; i < n; i++) pts.push([tArr[i], valueAt(i)]);
    return pts;
  }
  // What the timeline can plot. Cyan: the truth, drawn as a wide faint band so a reading
  // that agrees with it shows as a thin line inside it; amber: what PX4 received; pink: commands.
  const DEG = 180 / Math.PI, GAP_S = 0.25; // a line bridges gaps in its samples up to GAP_S
  const PLOTS = (() => {
    const d = lead, s = d.sens || {}, n = d.t.length, sets = {};
    const truthLine = (f) => ({ c: CSS.truth, w: 3.5, a: 0.45, pts: series(d.t, f, n) });
    const px4Line = (tArr, f) => ({ c: CSS.px4, pts: series(tArr, f, tArr.length) });
    const flight = [
      { label: "height m", lines: [truthLine((i) => d.pos[i * 3 + 2] + DATA.com_z)] },
      { label: "speed m/s", lines: [truthLine((i) => Math.hypot(d.vel[i * 3], d.vel[i * 3 + 1]))] },
    ];
    if (d.px4 && d.px4.height) flight[0].lines.push(px4Line(d.px4.height.t, (i) => d.px4.height.h[i]));
    if (d.px4 && d.px4.sp) flight[1].lines.push({ c: CSS.cmd, step: true, pts: series(d.px4.sp.t, (i) => Math.hypot(d.px4.sp.vel[i * 3], d.px4.sp.vel[i * 3 + 1]), d.px4.sp.t.length) });
    sets.flight = { label: "Flight: height, speed", short: "Flight", rows: flight };
    if (s.range) {
      const R = s.range, one = new Float32Array(1);
      sets.range = { label: "Range finder", short: "Range", rows: [
        { label: "range m", lines: [truthLine((i) => R.truth[i]), px4Line(R.t, (i) => R.r[i])] },
        { label: "reading − truth cm", sym: true, min: 1, lines: [px4Line(R.t, (i) => (R.r[i] - interp(d.t, R.truth, 1, R.t[i], one)[0]) * 100)] },
      ] };
    }
    if (s.flow) {
      const F = s.flow;
      sets.flow = { label: "Optical flow: velocity", short: "Flow", rows: [0, 1].map((k) => ({
        label: k ? "right m/s" : "forward m/s", sym: true,
        lines: [truthLine((i) => F.truth[i * 2 + k]), px4Line(F.t, (i) => F.v[i * 2 + k])] })) };
    }
    if (s.gyro) {
      const G = s.gyro;
      sets.gyro = { label: "Gyro: body rates", short: "Gyro", rows: ["roll", "pitch", "yaw"].map((a, k) => ({
        label: `${a} °/s`, sym: true, min: 2,
        lines: [truthLine((i) => G.truth[i * 3 + k] * DEG), px4Line(G.t, (i) => G.w[i * 3 + k] * DEG)] })) };
    }
    return sets;
  })();
  let plotKey = "flight";
  const scaleText = (h) => h.toFixed(h >= 10 ? 0 : h >= 1 ? 1 : 2);

  function drawChartBackground() {
    chartDpr = Math.min(window.devicePixelRatio || 1, 2);
    chartW = chart.clientWidth; chartH = chart.clientHeight;
    chart.width = Math.round(chartW * chartDpr); chart.height = Math.round(chartH * chartDpr);
    const off = document.createElement("canvas");
    off.width = chart.width; off.height = chart.height;
    const g = off.getContext("2d");
    g.scale(chartDpr, chartDpr);
    g.fillStyle = "rgba(255,255,255,0.035)";
    g.fillRect(0, 0, chartW, chartH);
    const rows = PLOTS[plotKey].rows, nRows = rows.length;
    const tickH = 9, rowGap = 4, rowH = (chartH - tickH - rowGap * nRows) / nRows;
    rows.forEach((r, k) => {
      const top = 2 + k * (rowH + rowGap);
      let hi = r.min || 0.2;
      r.lines.forEach((l) => l.pts.forEach((p) => { const v = r.sym ? Math.abs(p[1]) : p[1]; if (Number.isFinite(v) && v > hi) hi = v; }));
      hi *= 1.12;
      const lo = r.sym ? -hi : 0;
      const y = (v) => top + rowH - ((v - lo) / (hi - lo)) * rowH;
      g.strokeStyle = CSS.grid; g.lineWidth = 1;
      g.beginPath(); g.moveTo(0, top + rowH + 0.5); g.lineTo(chartW, top + rowH + 0.5);
      if (r.sym) { g.moveTo(0, Math.round(y(0)) + 0.5); g.lineTo(chartW, Math.round(y(0)) + 0.5); }
      g.stroke();
      r.lines.forEach((l) => {
        g.strokeStyle = l.c; g.lineWidth = l.w || 1.4; g.globalAlpha = l.a || 0.95; g.lineJoin = "round";
        g.beginPath();
        let pen = false, prevY = null, lastT = -Infinity;
        l.pts.forEach(([pt, pv]) => {
          if (!Number.isFinite(pv)) return;
          const px = tx(pt), py = y(pv);
          if (!pen || pt - lastT > GAP_S) { g.moveTo(px, py); pen = true; }
          else { if (l.step && prevY !== null) g.lineTo(px, prevY); g.lineTo(px, py); }
          prevY = py; lastT = pt;
        });
        g.stroke();
        g.globalAlpha = 1;
      });
      // The row's label over its lines, on a dark backing so a short row (landscape) stays readable.
      const label = `${r.label}  ${r.sym ? "±" : ""}${scaleText(hi)}`;
      g.font = "10px ui-monospace, Menlo, monospace";
      g.fillStyle = "rgba(20,23,28,0.8)";
      g.fillRect(3, top + 1, g.measureText(label).width + 6, 12);
      g.fillStyle = CSS.dim;
      g.fillText(label, 6, top + 10);
    });
    // event ticks along the bottom
    const yT = chartH - tickH;
    events.forEach((e) => {
      g.fillStyle = e.level === "error" ? "#ff5d5d" : e.level === "warning" ? CSS.px4
        : e.kind === "mode" || e.kind === "arming" ? "#e8ebef" : "rgba(255,255,255,0.35)";
      g.fillRect(Math.round(tx(e.t)) - 1, yT + 1, 2, e.kind === "message" ? tickH - 4 : tickH - 1);
    });
    chartBg = off;
  }
  function drawChart() {
    if (!chartBg) return;
    cctx.setTransform(1, 0, 0, 1, 0, 0);
    cctx.clearRect(0, 0, chart.width, chart.height);
    cctx.drawImage(chartBg, 0, 0);
    cctx.scale(chartDpr, chartDpr);
    const x = tx(t);
    cctx.fillStyle = "rgba(255,255,255,0.06)";
    cctx.fillRect(0, 0, x, chartH);
    cctx.strokeStyle = "#ffffff"; cctx.lineWidth = 1.5;
    cctx.beginPath(); cctx.moveTo(x, 0); cctx.lineTo(x, chartH); cctx.stroke();
    cctx.fillStyle = "#ffffff";
    cctx.beginPath(); cctx.arc(x, 4, 4, 0, Math.PI * 2); cctx.fill();
  }
  let scrubbing = false, wasPlaying = false;
  function scrubTo(ev) {
    const r = chart.getBoundingClientRect();
    t = Math.min(Math.max(xt(ev.clientX - r.left), T0), T1);
    update(t);
  }
  chart.addEventListener("pointerdown", (ev) => {
    scrubbing = true; wasPlaying = playing; setPlaying(false);
    chart.setPointerCapture(ev.pointerId);
    scrubTo(ev);
  });
  chart.addEventListener("pointermove", (ev) => { if (scrubbing) scrubTo(ev); });
  const endScrub = () => { if (scrubbing) { scrubbing = false; if (wasPlaying) setPlaying(true); } };
  chart.addEventListener("pointerup", endScrub);
  chart.addEventListener("pointercancel", endScrub);

  // ---------------------------------------------------------------- controls
  const ICON_PLAY = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 2.5v11l9-5.5z" fill="currentColor"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3.5 2.5h3v11h-3zM9.5 2.5h3v11h-3z" fill="currentColor"/></svg>';
  function setPlaying(on) {
    if (on && t >= T1 - 1e-3) t = T0; // play at the end starts again
    playing = on;
    const b = $("b-play");
    b.innerHTML = on ? ICON_PAUSE : ICON_PLAY;
    b.setAttribute("aria-label", on ? "Pause" : "Play");
  }
  function setSpeed(i) {
    speedIdx = Math.max(0, Math.min(i, SPEEDS.length - 1));
    $("b-speed").textContent = `${SPEEDS[speedIdx]}×`;
  }

  // ---------------------------------------------------------------- menus
  // A button opens its menu (above the button in the lower half of the screen,
  // below it otherwise); pick an item, or tap anywhere else, or Esc, to close it.
  let openMenuEl = null, openAnchor = null;
  function buildMenu(menuEl, items) {
    menuEl.innerHTML = "";
    menuEl._buttons = [];
    items.forEach((it) => {
      if (it === "sep") {
        const sep = document.createElement("div");
        sep.className = "sep"; sep.setAttribute("role", "separator");
        menuEl.appendChild(sep);
        return;
      }
      const b = document.createElement("button");
      b.type = "button"; b.setAttribute("role", it.role || "menuitemradio"); b.textContent = it.label;
      b.onclick = () => { it.pick(); closeMenu(); };
      b._checked = it.checked;
      menuEl.appendChild(b);
      menuEl._buttons.push(b);
    });
  }
  function openMenu(menuEl, anchor) {
    closeMenu();
    menuEl._buttons.forEach((b) => b.setAttribute("aria-checked", String(!!b._checked())));
    menuEl.hidden = false;
    const r = anchor.getBoundingClientRect(), w = menuEl.offsetWidth, above = r.top > window.innerHeight / 2;
    menuEl.style.left = `${Math.max(8, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 8))}px`;
    menuEl.style.top = above ? "" : `${r.bottom + 8}px`;
    menuEl.style.bottom = above ? `${window.innerHeight - r.top + 8}px` : "";
    menuEl.style.maxHeight = `${Math.max(120, (above ? r.top : window.innerHeight - r.bottom) - 16)}px`;
    anchor.setAttribute("aria-expanded", "true");
    openMenuEl = menuEl; openAnchor = anchor;
    const cur = menuEl._buttons.find((b) => b.getAttribute("aria-checked") === "true") || menuEl._buttons[0];
    if (cur) cur.focus({ preventScroll: true });
  }
  function closeMenu() {
    if (!openMenuEl) return false;
    openMenuEl.hidden = true;
    openAnchor.setAttribute("aria-expanded", "false");
    openMenuEl = openAnchor = null;
    return true;
  }
  function menuButton(button, menuEl) {
    button.onclick = () => { if (openMenuEl === menuEl) closeMenu(); else openMenu(menuEl, button); };
  }
  document.addEventListener("pointerdown", (ev) => {
    if (openMenuEl && !openMenuEl.contains(ev.target) && !openAnchor.contains(ev.target)) closeMenu();
  }, true);
  window.addEventListener("resize", () => closeMenu());

  // Playback speeds, fastest at the top.
  buildMenu($("speed-menu"), SPEEDS.map((sp, i) => ({ label: `${sp}×`, checked: () => i === speedIdx, pick: () => setSpeed(i) })).reverse());
  menuButton($("b-speed"), $("speed-menu"));

  // What the timeline plots (and the readout under the others follows it).
  function setPlots(key) {
    plotKey = key;
    $("b-plots").textContent = `${PLOTS[key].short} ▾`;
    drawChartBackground();
    updateHud(t);
    dirty = true;
  }
  buildMenu($("plots-menu"), Object.entries(PLOTS).map(([key, p]) => ({ label: p.label, checked: () => key === plotKey, pick: () => setPlots(key) })));
  menuButton($("b-plots"), $("plots-menu"));
  $("b-plots").hidden = Object.keys(PLOTS).length < 2;

  // ---------------------------------------------------------------- the camera picture
  // The frame at or before the cursor, with the predicted outlines for that frame.
  // Tap the picture to enlarge it; its chip picks the camera.
  let camIdx = 0, camOn = cams.length > 0, camBig = false, outlinesOn = true, camFrame = -1;
  const camBox = $("cam-box"), camImg = $("cam-img"), camCanvas = $("cam-outline");
  const OUTLINE = "#ff3df2";
  function showCamera() {
    camBox.hidden = !cams.length;
    if (!cams.length) return;
    const c = cams[camIdx];
    camBox.classList.toggle("off", !camOn);
    camBox.classList.toggle("big", camOn && camBig);
    $("cam-pick").textContent = camOn ? `${c.short} ▾` : "Camera ▾";
    $("cam").classList.toggle("pixels", c.size[0] <= 160);
    camBox.style.setProperty("--cam-aspect", String(c.size[0] / c.size[1]));
    camImg.alt = `${c.label}: the frame at the cursor`;
    camFrame = -1;
    updateCamera(t);
  }
  function updateCamera(x) {
    if (!camOn || !cams.length) return;
    const c = cams[camIdx], i = lower(c.t, x);
    if (i === camFrame) return;
    camFrame = i;
    camImg.src = `data:image/jpeg;base64,${c.frames[i]}`;
    $("cam-time").textContent = `${fmt(c.t[i], 2)} s`;
    drawOutlines();
  }
  function drawOutlines() {
    const w = camCanvas.clientWidth, h = camCanvas.clientHeight, dpr = Math.min(window.devicePixelRatio || 1, 2);
    camCanvas.width = Math.max(1, Math.round(w * dpr));
    camCanvas.height = Math.max(1, Math.round(h * dpr));
    const g = camCanvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    if (!outlinesOn || !camOn || camFrame < 0 || !cams.length) return;
    const c = cams[camIdx], a = c.off[camFrame], b = c.off[camFrame + 1];
    g.strokeStyle = OUTLINE; g.lineWidth = 1.5; g.lineCap = "round";
    g.beginPath();
    for (let k = a; k + 3 < b; k += 4) { g.moveTo(c.seg[k] * w, c.seg[k + 1] * h); g.lineTo(c.seg[k + 2] * w, c.seg[k + 3] * h); }
    g.stroke();
  }
  if (cams.length) {
    if (window.ResizeObserver) new ResizeObserver(() => drawOutlines()).observe($("cam"));
    $("cam").onclick = () => { camBig = !camBig; showCamera(); };
    buildMenu($("cam-menu"), [
      ...cams.map((c, i) => ({ label: c.label, checked: () => camOn && i === camIdx, pick: () => { camIdx = i; camOn = true; showCamera(); } })),
      { label: "Off", checked: () => !camOn, pick: () => { camOn = false; camBig = false; showCamera(); } },
      "sep",
      { label: "Predicted outlines", role: "menuitemcheckbox", checked: () => outlinesOn, pick: () => { outlinesOn = !outlinesOn; drawOutlines(); } },
    ]);
    menuButton($("cam-pick"), $("cam-menu"));
  }

  $("b-play").onclick = () => setPlaying(!playing);
  $("b-follow").onclick = () => { if (follow) setFollow(false); else { frameDrone(); setFollow(true); } };
  $("b-wide").onclick = wide;
  $("b-top").onclick = top;
  $("b-info").onclick = () => openSheet(DATA.tests.length ? "checks" : "events");
  $("home").hidden = !location.protocol.startsWith("http"); // a page opened from a file has no main page to go to
  $("outcome").onclick = () => openSheet(DATA.tests.length ? "checks" : "run");
  controls.addEventListener("start", () => { dirty = true; });
  controls.addEventListener("change", () => { dirty = true; });

  window.addEventListener("keydown", (ev) => {
    if (ev.target && ev.target.tagName === "INPUT") return;
    if (openMenuEl && ["ArrowUp", "ArrowDown", " ", "Enter"].includes(ev.key)) {
      if (ev.key.startsWith("Arrow")) {  // move through the menu; Space/Enter pick
        const items = openMenuEl._buttons, k = Math.max(0, items.indexOf(document.activeElement));
        items[Math.max(0, Math.min(items.length - 1, k + (ev.key === "ArrowDown" ? 1 : -1)))].focus();
        ev.preventDefault();
      }
      return;
    }
    const step = ev.shiftKey ? 0.1 : 1;
    if (ev.key === " ") { setPlaying(!playing); ev.preventDefault(); }
    else if (ev.key === "ArrowRight") { t = Math.min(t + step, T1); update(t); }
    else if (ev.key === "ArrowLeft") { t = Math.max(t - step, T0); update(t); }
    else if (ev.key === "f") $("b-follow").click();
    else if (ev.key === "]") setSpeed(speedIdx + 1);
    else if (ev.key === "[") setSpeed(speedIdx - 1);
    else if (ev.key === "Escape") { if (!closeMenu()) closeSheet(); }
  });

  // ---------------------------------------------------------------- the sheet
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const tabs = {};
  if (DATA.tests.length) tabs.checks = "Checks";
  tabs.events = `Events (${events.length})`;
  if (lead.sens || cams.length || DATA.cameras_error) tabs.sensors = "Sensors";
  tabs.layers = "Layers";
  tabs.run = "Run";
  const nav = document.querySelector("#sheet .tabs");
  Object.entries(tabs).forEach(([key, label]) => {
    const b = document.createElement("button");
    b.type = "button"; b.setAttribute("role", "tab"); b.dataset.tab = key; b.textContent = label;
    b.onclick = () => openSheet(key);
    nav.appendChild(b);
  });
  $("sheet-close").onclick = closeSheet;

  function openSheet(key) {
    $("sheet").hidden = false;
    nav.querySelectorAll("button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === key)));
    const body = $("sheet-body");
    body.innerHTML = "";
    body.scrollTop = 0;
    if (key === "checks") body.innerHTML = checksHtml();
    else if (key === "events") renderEvents(body);
    else if (key === "layers") renderLayers(body);
    else if (key === "sensors") body.innerHTML = sensorsHtml();
    else body.innerHTML = runHtml();
  }
  function closeSheet() { $("sheet").hidden = true; }

  function checksHtml() {
    return DATA.tests.map((test) => {
      const ok = test.checks.filter((c) => c.passed).length;
      const head = `<h3>${test.outcome === "passed" ? "✅" : test.outcome === "skipped" ? "⏭️" : "❌"} ${esc(test.id.split("::").pop())}
        <span class="c-dim">· ${ok}/${test.checks.length} checks · ${esc(test.outcome)}</span></h3>`;
      const doc = test.doc ? `<p class="test-doc">${esc(test.doc)}</p>` : "";
      const rows = test.checks.map((c) => `<div class="check ${c.passed ? "" : "fail"}">
          <span class="mark">${c.passed ? "✅" : "❌"}</span><span class="name">${esc(c.name)}</span>
          <span class="vals">${esc(c.measured)} <span class="c-dim">(expected ${esc(c.expected)})</span></span>
          ${c.why ? `<span class="why">${esc(c.why)}</span>` : ""}</div>`).join("");
      return head + doc + (rows || "<p>No checks recorded.</p>");
    }).join("");
  }
  function statsTable(rows) {
    const body = rows.filter(([, st]) => st).map(([label, st]) => {
      const dp = st.unit === "m/s" ? 3 : 2;
      return `<tr><th>${esc(label)}</th><td>${fmt(st.bias, dp)}</td><td>${fmt(st.rms, dp)}</td><td>${fmt(st.max, dp)}</td><td class="c-dim">${esc(st.unit)}</td></tr>`;
    }).join("");
    return body ? `<table class="stats"><thead><tr><th></th><th>bias</th><th>rms</th><th>max</th><th></th></tr></thead><tbody>${body}</tbody></table>`
      : "<p>Too few samples while the truth was recorded to compare.</p>";
  }
  function sensorsHtml() {
    const s = lead.sens || {}, parts = [];
    parts.push(`<p><span class="c-px4">Amber</span>: what PX4 received. <span class="c-truth">Cyan</span>: what the truth says it should have been.
      Error = PX4 − truth. Plot a sensor with the chip at the top right of the timeline.</p>`);
    if (s.range) parts.push(`<h3>Range finder</h3><p>Its reading against the true distance along its beam to the floor.
      The beam is drawn under the drone, as long as the reading.</p>${statsTable([["range", s.range.stats]])}`);
    if (s.flow) parts.push(`<h3>Optical flow</h3><p>PX4's velocity from flow and range (estimator_optical_flow_vel), in the body frame,
      against the true velocity. Samples PX4 marked quality 0 are left out.</p>${statsTable([["forward", s.flow.stats.forward], ["right", s.flow.stats.right]])}`);
    if (s.gyro) parts.push(`<h3>Gyro</h3><p>PX4's body rates (vehicle_angular_velocity: filtered, bias-corrected) against the truth's.
      The truth's rates come from orientations recorded ${DATA.rate_hz} times a second, which rounds off the peaks of very fast
      turns: compare the shapes more than the peaks.</p>${statsTable([["roll", s.gyro.stats.roll], ["pitch", s.gyro.stats.pitch], ["yaw", s.gyro.stats.yaw]])}`);
    if (cams.length) {
      const rows = cams.map((c) => `<dt>${esc(c.label)}</dt><dd>${c.t.length} frames, ${fmt((c.keptHz || 0) / c.every, 1)} a second,
        ${c.size[0]}×${c.size[1]}${c.src ? ` of ${c.src[0]}×${c.src[1]}` : ""}${c.error ? ` · <span class="c-bad">${esc(c.error)}</span>` : ""}</dd>`).join("");
      parts.push(`<h3>Cameras</h3><p>A few frames a second of each camera, shrunk. <span style="color:${OUTLINE}">Magenta</span>: the outlines
        of the tape, marker and board, projected into each frame from the drone's true pose at that frame's time with the camera
        model the sensor tests use. On the objects: the camera's pose, lens and timing agree with the world. Tap the picture to
        enlarge it; its chip picks the camera.</p><dl class="run">${rows}</dl>`);
    } else if (DATA.cameras_error) parts.push(`<h3>Cameras</h3><p class="c-bad">${esc(DATA.cameras_error)}</p>`);
    return parts.join("");
  }
  function renderEvents(body) {
    if (!events.length) { body.innerHTML = "<p>No PX4 events in this run (PX4 was not running, or left no flight log).</p>"; return; }
    body.innerHTML = "<p>From PX4's flight log: mode and arming changes, and its console messages. Tap one to go there.</p>";
    events.forEach((e) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `event ${e.kind} ${e.level}`;
      const m = /^\[([a-z0-9_]+)\]\s*(.*)$/.exec(e.text);
      const text = m ? `${esc(m[2])} <span class="c-dim">${esc(m[1])}</span>` : esc(e.text);
      b.innerHTML = `<span class="t">${fmt(e.t, 2)} s</span><span class="x">${e.kind === "mode" ? "mode → " : ""}${text}</span>`;
      b.onclick = () => { t = Math.max(T0, Math.min(T1, e.t - 1.0)); setPlaying(false); update(t); closeSheet(); };
      body.appendChild(b);
    });
  }
  function renderLayers(body) {
    body.innerHTML = "<p>What is drawn over the flight.</p>";
    Object.entries(layers).forEach(([key, L]) => {
      const row = document.createElement("label");
      row.className = "layer";
      row.innerHTML = `<input type="checkbox" ${L.on ? "checked" : ""}><span class="sw" style="background:${L.colour}"></span><span>${esc(L.label)}</span>`;
      row.querySelector("input").onchange = (ev) => { L.on = ev.target.checked; applyLayers(); update(t); };
      body.appendChild(row);
    });
    const note = document.createElement("p");
    note.innerHTML = `<span class="c-truth">Cyan</span>: the truth (Gazebo). <span class="c-px4">Amber</span>: PX4's estimate and its height above the floor (range finder). <span class="c-cmd">Pink</span>: the velocity PX4 was commanded. Orange tick: the drone's nose. In the camera picture, <span style="color:#ff3df2">magenta</span>: where the world's tape, marker and board should appear, from the drone's true pose.`;
    body.appendChild(note);
  }
  function applyLayers() {
    Object.values(layers).forEach((L) => L.objs.forEach((o) => { o.visible = L.on; }));
  }
  function runHtml() {
    const d = lead;
    const rows = [
      ["Run", DATA.run], ["Started", DATA.started], ["World", DATA.world], ["PX4", DATA.px4_version || "not running"],
      ["Host", DATA.host], ["Recorded", `${fmt(T1 - T0, 1)} s of simulation, ${DATA.rate_hz} poses a second${DATA.truncated ? " (stopped at the recording limit)" : ""}`],
      ["Drone", drones.map((x) => x.name).join(", ")],
    ];
    if (d.px4 && d.px4.est) rows.push(["Estimate", `PX4's local frame starts wherever its estimator started; its path is shifted to meet the truth at t ${fmt(d.px4.est.anchor_t, 2)} s, so a gap after that is drift.`]);
    if (d.px4 && d.px4.clock) rows.push(["Clocks", `PX4's copy of the truth lines up with Gazebo's at a shift of ${fmt(d.px4.clock.shift_s, 2)} s (${fmt(d.px4.clock.rms_m * 100, 1)} cm rms): ${Math.abs(d.px4.clock.shift_s) <= 0.02 ? "one clock" : "the clocks differ"}.`]);
    rows.push(["Made", DATA.created]);
    return `<dl class="run">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
      <p style="margin-top:14px">Drag to orbit, pinch to zoom, two fingers to pan. Drag along the timeline to move through the run; its menu picks what it plots. Tap the camera picture to enlarge it. Keys: space play/pause, ←/→ 1 s (shift 0.1 s), [ ] speed, f follow.</p>`;
  }

  // ---------------------------------------------------------------- header
  (function header() {
    $("title").textContent = DATA.title;
    const started = DATA.started ? new Date(DATA.started) : null;
    const when = started && !Number.isNaN(started.getTime())
      ? started.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : DATA.run;
    $("subtitle").textContent = [when, `${fmt(T1 - T0, 1)} s`, DATA.px4_version ? `PX4 ${DATA.px4_version}` : "no PX4"].join(" · ");
    const pill = $("outcome");
    if (!DATA.tests.length) { pill.textContent = "RUN"; return; }
    const outcomes = DATA.tests.map((x) => x.outcome);
    const all = DATA.tests.flatMap((x) => x.checks), ok = all.filter((c) => c.passed).length;
    const worst = outcomes.includes("error") ? "error" : outcomes.includes("failed") ? "failed" : outcomes.every((o) => o === "skipped") ? "skipped" : "passed";
    pill.classList.add(worst);
    pill.textContent = `${worst.toUpperCase()}${all.length ? ` ${ok}/${all.length}` : ""}`;
    if (DATA.tests.length > 1) $("title").textContent = `${DATA.title} · ${DATA.tests.length} tests`;
  })();

  // ---------------------------------------------------------------- loop
  function resize() {
    const w = window.innerWidth, h = window.innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    drawChartBackground();
    dirty = true;
  }
  window.addEventListener("resize", resize);
  window.addEventListener("orientationchange", () => setTimeout(resize, 200));

  let last = performance.now();
  function frame(now) {
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    if (playing && !scrubbing) {
      t += dt * SPEEDS[speedIdx];
      if (t >= T1) { t = T1; setPlaying(false); }
      update(t);
    }
    const moved = controls.update();
    if (moved || dirty) {
      renderer.render(scene, camera);
      drawChart();
      dirty = false;
    }
    requestAnimationFrame(frame);
  }

  applyLayers();
  resize();
  update(t);
  frameDrone();
  setSpeed(speedIdx);
  showCamera();
  setPlaying(true);
  requestAnimationFrame(frame);
})();
