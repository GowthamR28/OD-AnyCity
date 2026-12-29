// Animated desire lines as a MapLibre custom layer.
// WebGPU draws them where the browser offers it; otherwise WebGL 2 draws the same picture with fewer dots.
// Each line fades in from home to work, so direction reads in a still image too. Dots are commuters:
// every dot stands for the same number of people, and all of them move at one ground speed.
// The dots have a canvas of their own above the map: moving them must never make the map redraw.
import { MercatorCoordinate } from "./vendor/maplibre-gl.mjs";

// No graphics card: every pixel is drawn by the processor, so the app does less and draws dots less often.
export const slow = (() => {
  const gl = document.createElement("canvas").getContext("webgl2"), info = gl?.getExtension("WEBGL_debug_renderer_info");
  const name = gl ? String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : "";
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return /basic render|swiftshader|llvmpipe|software/i.test(name);
})();
const SEG = 40, FLOATS = 12, SPEED = 1.7; // km of map a second
const BUDGET = { WebGPU: 9000, WebGL: 2600 }; // dots in all
export const zoomWidth = z => Math.min(1.9, Math.max(.5, 2 ** ((z - 10.4) * .5)));

/* Both shaders below are the same code in two languages. Keep them in step.
   Line instance: home xy, work xy | width px, lively, order 0..1, km | rgb, -
   Dot instance:  home xy, work xy | width px, km, phase, laps a second | rgb, - */
const CURVE = `
uniform mat4 u_m; uniform vec2 u_px; uniform float u_lift,u_zoom,u_time,u_age,u_fade,u_dots;
layout(location=0) in vec4 a_ab; layout(location=1) in vec4 a_s; layout(location=2) in vec4 a_c;
vec4 at(float t){
  vec2 a=a_ab.xy,b=a_ab.zw,d=b-a,c=(a+b)*.5+vec2(d.y,-d.x)*.13; // bows to the left of travel
  vec2 p=mix(mix(a,c,t),mix(c,b,t),t);
  return u_m*vec4(p,u_lift*t*(1.-t)*length(d)*1.5,1.);
}
vec2 screen(vec4 p){ return p.xy/p.w*u_px*.5; }
float width(){ return max(.8,min(a_s.x*u_zoom,1.+distance(screen(at(0.)),screen(at(1.)))*.045)); } // short lines stay lines, not blocks
`;
const LINE_V = `#version 300 es
${CURVE}
out float v_t; out float v_side; out float v_half; flat out vec4 v_c; flat out float v_front;
void main(){
  float t=float(gl_VertexID/2)/${SEG}.,e=gl_VertexID%2==0?-1.:1.; vec4 p=at(t);
  vec2 dir=screen(at(min(t+.02,1.)))-screen(at(max(t-.02,0.))); float l=length(dir); dir=l>0.?dir/l:vec2(1,0);
  float w=width()*mix(.45,1.,t),h=w*.5+2.;
  p.xy+=vec2(-dir.y,dir.x)*e*h*2./u_px*p.w; gl_Position=p;
  v_t=t; v_side=e*h; v_half=w*.5; v_c=vec4(a_c.rgb,a_s.y);
  float go=clamp((u_age-a_s.z*.7)/.9,0.,1.); v_front=1.-pow(1.-go,4.);
}`;
const LINE_F = `#version 300 es
precision highp float;
uniform float u_fade; in float v_t; in float v_side; in float v_half; flat in vec4 v_c; flat in float v_front; out vec4 o;
void main(){
  float side=abs(v_side),core=clamp(v_half+.5-side,0.,1.),edge=clamp(v_half+1.4-side,0.,1.)*.7*v_c.a*step(1.1,v_half)*smoothstep(.2,.7,v_t);
  float a=core*mix(.2,1.,smoothstep(0.,.75,v_t))*mix(.74,.97,smoothstep(.4,1.6,v_half));
  float front=v_front*1.15,shown=smoothstep(front,front-.15,v_t)*u_fade;
  o=vec4(v_c.rgb*a+edge*(1.-a),a+edge*(1.-a))*shown;
}`;
const DOT_V = `#version 300 es
${CURVE}
out vec2 v_q; out float v_r; flat out float v_l; flat out vec4 v_c;
void main(){
  float t=fract(a_s.z+u_time*a_s.w); vec4 p=at(t);
  vec2 dir=screen(at(min(t+.01,1.)))-screen(at(max(t-.01,0.))); float l=length(dir); dir=l>0.?dir/l:vec2(1,0);
  float w=width()*mix(.45,1.,t),r=clamp(w*.34,.9,1.9),tail=clamp(distance(screen(at(0.)),screen(at(1.)))*.16,5.,20.)*smoothstep(0.,.2,t);
  vec2 q=vec2(gl_VertexID%2==0?-tail-1.:r+1.5,(gl_VertexID<2?-1.:1.)*(r+1.5)); v_r=r; v_l=max(tail,.1); v_q=q;
  p.xy+=(dir*q.x+vec2(-dir.y,dir.x)*q.y)*2./u_px*p.w; gl_Position=p;
  v_c=vec4(mix(a_c.rgb*.85,vec3(1.,.95,.88),smoothstep(2.4,3.4,w)),smoothstep(0.,.12,t)*(1.-smoothstep(.94,1.,t))*smoothstep(30.,60.,distance(screen(at(0.)),screen(at(1.))))*u_dots);
}`;
const DOT_F = `#version 300 es
precision highp float;
in vec2 v_q; in float v_r; flat in float v_l; flat in vec4 v_c; out vec4 o;
void main(){ // a round head with a tail that thins out behind it
  float back=clamp(1.+v_q.x/v_l,0.,1.),d=v_q.x>0.?length(v_q):abs(v_q.y),a=clamp(v_r*(v_q.x>0.?1.:mix(.3,1.,back))+.5-d,0.,1.)*(v_q.x>0.?1.:back*back)*v_c.a;
  o=vec4(v_c.rgb*a,a);
}`;
const BLIT_V = `#version 300 es
out vec2 v; void main(){ vec2 p=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.); v=vec2(p.x*.5+.5,.5-p.y*.5); gl_Position=vec4(p,0,1); }`;
const BLIT_F = `#version 300 es
precision mediump float; uniform sampler2D u_t; in vec2 v; out vec4 o; void main(){ o=texture(u_t,v); }`;

const WGSL = `
struct U { m:mat4x4f, px:vec2f, lift:f32, zoom:f32, time:f32, age:f32, fade:f32, dots:f32 }
@group(0) @binding(0) var<uniform> u:U;
struct In { @location(0) ab:vec4f, @location(1) s:vec4f, @location(2) c:vec4f }
fn at(ab:vec4f,t:f32)->vec4f {
  let a=ab.xy; let b=ab.zw; let d=b-a; let c=(a+b)*.5+vec2f(d.y,-d.x)*.13;
  let p=mix(mix(a,c,t),mix(c,b,t),t);
  return u.m*vec4f(p,u.lift*t*(1.-t)*length(d)*1.5,1.);
}
fn scr(p:vec4f)->vec2f { return p.xy/p.w*u.px*.5; }
fn wide(i:In)->f32 { return max(.8,min(i.s.x*u.zoom,1.+distance(scr(at(i.ab,0.)),scr(at(i.ab,1.)))*.045)); }
fn clip(p:vec4f,by:vec2f)->vec4f { return vec4f(p.xy+by*2./u.px*p.w,(p.z+p.w)*.5,p.w); } // WebGPU depth runs 0 to 1

struct Line { @builtin(position) p:vec4f, @location(0) t:f32, @location(1) side:f32, @location(2) half:f32, @location(3) @interpolate(flat) c:vec4f, @location(4) @interpolate(flat) front:f32 }
@vertex fn lineV(@builtin(vertex_index) n:u32,i:In)->Line {
  let t=f32(n/2u)/${SEG}.; let e=select(1.,-1.,n%2u==0u);
  let run=scr(at(i.ab,min(t+.02,1.)))-scr(at(i.ab,max(t-.02,0.))); let l=length(run); let dir=select(vec2f(1.,0.),run/max(l,1e-6),l>0.);
  let w=wide(i)*mix(.45,1.,t); let h=w*.5+2.; var o:Line;
  o.p=clip(at(i.ab,t),vec2f(-dir.y,dir.x)*e*h); o.t=t; o.side=e*h; o.half=w*.5; o.c=vec4f(i.c.rgb,i.s.y);
  let go=clamp((u.age-i.s.z*.7)/.9,0.,1.); o.front=1.-pow(1.-go,4.); return o;
}
@fragment fn lineF(i:Line)->@location(0) vec4f {
  let side=abs(i.side); let core=clamp(i.half+.5-side,0.,1.); let edge=clamp(i.half+1.4-side,0.,1.)*.7*i.c.a*step(1.1,i.half)*smoothstep(.2,.7,i.t);
  let a=core*mix(.2,1.,smoothstep(0.,.75,i.t))*mix(.74,.97,smoothstep(.4,1.6,i.half));
  let front=i.front*1.15; let shown=(1.-smoothstep(front-.15,front,i.t))*u.fade;
  return vec4f(i.c.rgb*a+edge*(1.-a),a+edge*(1.-a))*shown;
}
struct Dot { @builtin(position) p:vec4f, @location(0) q:vec2f, @location(1) r:f32, @location(2) @interpolate(flat) c:vec4f, @location(3) @interpolate(flat) l:f32 }
@vertex fn dotV(@builtin(vertex_index) n:u32,i:In)->Dot {
  let t=fract(i.s.z+u.time*i.s.w); let run=scr(at(i.ab,min(t+.01,1.)))-scr(at(i.ab,max(t-.01,0.))); let l=length(run); let dir=select(vec2f(1.,0.),run/max(l,1e-6),l>0.);
  let w=wide(i)*mix(.45,1.,t); let r=clamp(w*.34,.9,1.9); let tail=clamp(distance(scr(at(i.ab,0.)),scr(at(i.ab,1.)))*.16,5.,20.)*smoothstep(0.,.2,t);
  let q=vec2f(select(r+1.5,-tail-1.,n%2u==0u),select(1.,-1.,n<2u)*(r+1.5)); var o:Dot;
  o.r=r; o.l=max(tail,.1); o.q=q; o.p=clip(at(i.ab,t),dir*q.x+vec2f(-dir.y,dir.x)*q.y);
  o.c=vec4f(mix(i.c.rgb*.85,vec3f(1.,.95,.88),smoothstep(2.4,3.4,w)),smoothstep(0.,.12,t)*(1.-smoothstep(.94,1.,t))*smoothstep(30.,60.,distance(scr(at(i.ab,0.)),scr(at(i.ab,1.))))*u.dots); return o;
}
@fragment fn dotF(i:Dot)->@location(0) vec4f {
  let head=i.q.x>0.; let back=clamp(1.+i.q.x/i.l,0.,1.); let d=select(abs(i.q.y),length(i.q),head);
  let a=clamp(i.r*select(mix(.3,1.,back),1.,head)+.5-d,0.,1.)*select(back*back,1.,head)*i.c.a; return vec4f(i.c.rgb*a,a);
}`;

function program(gl, vs, fs) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  return { p, u: Object.fromEntries(["m", "px", "lift", "zoom", "time", "age", "fade", "dots", "t"].map(n => [n, gl.getUniformLocation(p, "u_" + n)])) };
}
function buffer(gl) {
  const vao = gl.createVertexArray(), b = gl.createBuffer(); gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, b);
  for (let i = 0; i < 3; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 4, gl.FLOAT, false, FLOATS * 4, i * 16); gl.vertexAttribDivisor(i, 1); }
  gl.bindVertexArray(null); return { vao, b, n: 0 };
}
function put(gl, b, v) { gl.bindBuffer(gl.ARRAY_BUFFER, b.b); gl.bufferData(gl.ARRAY_BUFFER, v, gl.DYNAMIC_DRAW); b.n = v.length / FLOATS; }
function pass(gl, { p, u: at }, { vao, n }, verts, u) {
  gl.useProgram(p); gl.bindVertexArray(vao); gl.uniformMatrix4fv(at.m, false, u.subarray(0, 16)); gl.uniform2f(at.px, u[16], u[17]);
  ["lift", "zoom", "time", "age", "fade", "dots"].forEach((k, i) => gl.uniform1f(at[k], u[18 + i]));
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, verts, n); gl.bindVertexArray(null);
}

class Gpu {
  static async start(lost) {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return null;
    const device = await adapter.requestDevice(), g = new Gpu();
    const canvas = new OffscreenCanvas(1, 1), context = canvas.getContext("webgpu"), format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: "premultiplied" });
    device.pushErrorScope("validation");
    const module = device.createShaderModule({ code: WGSL });
    const layout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} }] });
    const over = { srcFactor: "one", dstFactor: "one-minus-src-alpha" };
    const pipe = name => device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), primitive: { topology: "triangle-strip" },
      vertex: { module, entryPoint: `${name}V`, buffers: [{ arrayStride: FLOATS * 4, stepMode: "instance", attributes: [0, 1, 2].map(i => ({ shaderLocation: i, offset: i * 16, format: "float32x4" })) }] },
      fragment: { module, entryPoint: `${name}F`, targets: [{ format, blend: { color: over, alpha: over } }] },
    });
    const uniforms = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    Object.assign(g, { device, format, canvas, context, uniforms, linePipe: pipe("line"), dotPipe: pipe("dot"), bind: device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: uniforms } }] }) });
    const wrong = await device.popErrorScope();
    if (wrong) { device.destroy(); throw new Error(wrong.message); }
    device.lost.then(e => { if (e.reason !== "destroyed") lost(); });
    return g;
  }
  load(lines, dots) {
    const put = (key, d) => { this[key]?.destroy(); this[key] = this.device.createBuffer({ size: Math.max(48, d.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }); this.device.queue.writeBuffer(this[key], 0, d); };
    put("lines", lines); put("dots", dots); this.count = [lines.length / FLOATS, dots.length / FLOATS];
  }
  pass(context, u, pipe, data, verts, n) {
    const { device } = this; device.queue.writeBuffer(this.uniforms, 0, u);
    const e = device.createCommandEncoder(), p = e.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }] });
    if (n) { p.setBindGroup(0, this.bind); p.setPipeline(pipe); p.setVertexBuffer(0, data); p.draw(verts, n); }
    p.end(); device.queue.submit([e.finish()]);
  }
  drawLines(w, h, u) {
    const { canvas } = this; if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    this.pass(this.context, u, this.linePipe, this.lines, (SEG + 1) * 2, this.count[0]); return canvas;
  }
}

export class FlowLayer {
  id = "flows"; type = "custom"; renderingMode = "2d";
  playing = true; lift = 0; liftTo = 0; clock = 0; count = 0; born = 0; fadeOnly = false; unit = 0; engine = "WebGL"; onchange = null;

  onAdd(map, gl) {
    this.map = map; this.gl = gl;
    this.lineP = program(gl, LINE_V, LINE_F); this.blitP = program(gl, BLIT_V, BLIT_F);
    this.lineB = buffer(gl); this.none = gl.createVertexArray(); this.above();
    this.texture = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.texture);
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE);
    if (this.flows) this.load();
    Gpu.start(() => { this.gpu = null; if (!this.removed) { this.above(); this.use("WebGL"); } }).then(g => {
      if (!g) return; if (this.removed) { g.device.destroy(); return; }
      this.gpu = g; this.above(); this.use("WebGPU");
    }).catch(e => console.warn("WebGPU is not usable here, drawing with WebGL:", e.message));
  }
  onRemove() { this.removed = true; cancelAnimationFrame(this.next); this.top?.remove(); this.gpu?.device.destroy(); this.gpu = null; }
  // The canvas for the dots, right above the map's own.
  above() {
    this.top?.remove(); const c = this.top = document.createElement("canvas"); c.className = "dots"; c.hidden = this.hidden; c.setAttribute("aria-hidden", "true");
    this.map.getCanvas().after(c); this.dotGl = null;
    if (this.gpu) { this.dotCtx = c.getContext("webgpu"); this.dotCtx.configure({ device: this.gpu.device, format: this.gpu.format, alphaMode: "premultiplied" }); return; }
    const gl = c.getContext("webgl2", { antialias: false, depth: false, premultipliedAlpha: true }); if (!gl) return;
    c.addEventListener("webglcontextlost", () => { if (this.top === c && !this.removed) setTimeout(() => { if (this.top !== c || this.removed) return; this.above(); if (this.flows) this.load(); }, 500); });
    this.dotP = program(gl, DOT_V, DOT_F); this.dotB = buffer(gl); this.dotGl = gl;
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
  show(on) { this.hidden = !on; if (this.top) this.top.hidden = !on; if (on) this.run(); }
  play(on) { this.playing = on; this.run(); }
  run() { if (!this.next && !this.removed) { this.last = performance.now(); this.next = requestAnimationFrame(() => this.tick()); } }
  tick() {
    this.next = 0; if (this.removed || this.hidden || !this.playing || !this.count) return;
    this.next = requestAnimationFrame(() => this.tick());
    const now = performance.now(); if (now - this.last < (slow ? 48 : 7)) return;
    this.clock += Math.min(.1, (now - this.last) / 1000); this.last = now; this.drawDots();
  }
  drawDots() {
    const { u, top } = this; if (!u || this.hidden || !top) return;
    const [w, h] = this.size; if (top.width !== w || top.height !== h) { top.width = w; top.height = h; }
    u[20] = this.clock; u[23] = this.fadeOnly ? 1 : Math.min(1, Math.max(0, (performance.now() - this.born) / 1000 - 1) / .6);
    if (this.gpu) { this.gpu.pass(this.dotCtx, u, this.gpu.dotPipe, this.gpu.dots, 4, u[23] > 0 ? this.gpu.count[1] : 0); return; }
    const gl = this.dotGl; if (!gl || gl.isContextLost()) return;
    gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); if (u[23] > 0) pass(gl, this.dotP, this.dotB, 4, u);
  }
  use(engine) { this.engine = engine; if (this.flows) this.load(); this.onchange?.(); this.map.triggerRepaint(); }

  // flows: [{a:[lng,lat], b:[lng,lat], w: width in pixels, trips, km, rgb:[r,g,b], quiet}], strongest last
  set(flows, redraw) {
    this.flows = flows; this.fadeOnly = !redraw || slow; this.born = performance.now();
    if (this.gl) { this.load(); this.map.triggerRepaint(); this.run(); }
  }
  load() {
    const { flows, gl } = this, first = flows[0], o = this.origin = first ? MercatorCoordinate.fromLngLat(first.a) : { x: 0, y: 0 };
    const live = flows.filter(f => !f.quiet), sum = live.reduce((t, f) => t + f.trips, 0), most = live.reduce((t, f) => Math.max(t, f.trips), 0);
    // One round number of commuters per dot, for every line alike.
    const need = Math.max(sum / BUDGET[this.engine], most / (live.length > 1 ? 5 : 14), 1), ten = 10 ** Math.floor(Math.log10(need));
    this.unit = [1, 2, 5, 10].map(m => m * ten).find(v => v >= need - 1e-9);
    const lines = new Float32Array(flows.length * FLOATS), dots = [];
    flows.forEach((f, i) => {
      const a = MercatorCoordinate.fromLngLat(f.a), b = MercatorCoordinate.fromLngLat(f.b), ends = [a.x - o.x, a.y - o.y, b.x - o.x, b.y - o.y];
      lines.set([...ends, f.w, f.quiet ? 0 : 1, 1 - (i + 1) / flows.length, f.km, ...f.rgb, 0], i * FLOATS);
      if (f.quiet) return;
      const n = Math.floor(f.trips / this.unit + (i * .618034) % 1);
      for (let q = 0; q < n; q++) dots.push(...ends, f.w, f.km, ((q + Math.random() * .8) / n + i * .618034) % 1, SPEED / Math.max(f.km, 1.5), ...f.rgb, 0);
    });
    const d = new Float32Array(dots); this.count = flows.length;
    if (this.gpu) { this.gpu.load(lines, d); return; }
put(gl, this.lineB, lines); if (this.dotGl) put(this.dotGl, this.dotB, d);
  }

  render(gl, args) {
    if (!this.flows) return;
    const now = performance.now(), dt = Math.min(.05, (now - (this.seen || now)) / 1000); this.seen = now;
    const still = slow || matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.lift = still ? this.liftTo : this.lift + (this.liftTo - this.lift) * Math.min(1, dt * 5);
    const age = still ? 1e6 : now - this.born, ease = x => 1 - (1 - Math.min(1, x)) ** 4;
    // Shift the matrix to the local origin in double precision; float32 alone jitters at street zoom.
    const m = Float64Array.from(args.defaultProjectionData.mainMatrix), { x, y } = this.origin;
    for (let i = 0; i < 4; i++) m[12 + i] += m[i] * x + m[4 + i] * y;
    const dpr = devicePixelRatio || 1, W = gl.drawingBufferWidth, H = gl.drawingBufferHeight;
    // Matrix, then: pixels x2, lift, zoom, time, age, fade, dots. Same order as struct U.
    const u = new Float32Array([...m, W / dpr, H / dpr, this.lift, zoomWidth(this.map.getZoom()), this.clock, this.fadeOnly ? 99 : age / 1000, this.fadeOnly ? .25 + .75 * ease(age / 260) : 1, 1]);
    this.u = u; this.size = [W, H]; this.drawDots(); // in the same frame as the map, so they never slide apart
    if (!this.count) return;
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.STENCIL_TEST); gl.disable(gl.CULL_FACE); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (this.gpu) {
      const picture = this.gpu.drawLines(W, H, u);
      gl.useProgram(this.blitP.p); gl.bindVertexArray(this.none); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, picture);
      gl.uniform1i(this.blitP.u.t, 0); gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else {
      pass(gl, this.lineP, this.lineB, (SEG + 1) * 2, u);
    }
    gl.bindVertexArray(null);
    if (age < (this.fadeOnly ? 300 : 1700) || Math.abs(this.liftTo - this.lift) > .002) this.map.triggerRepaint();
  }
}
