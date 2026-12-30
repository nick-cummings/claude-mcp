import { Gif } from './gif.js';
import type { Motion } from './motion.js';
import { encode, glyphs } from './preview.js';
import { camera, type ScenePart, type SceneView } from './scene.js';
import type { Step } from './solid.js';
import type { Vec } from './triangle-distance.js';

export const reportSize = [1200,680] as const;
export const movieSize = [704,464] as const;
const ink = 0x142e43, muted = 0x4e697b, gray = 0xd9e4e9, white = 0xffffff;
const teal = 0x087b80, orange = 0xce621b, paper = 0xf3f7f9;
const statusColor = { fail: 0xc52c46, pass: 0x087566, unverified: 0x985700 };
type Verdict = keyof typeof statusColor;
export type Diagram = {
  names: string[]; result: Verdict; overall: Verdict; view: SceneView;
  t: number; movingPair: boolean; verified: number | null;
  gap: number; required: number; touch: 'start' | 'end' | 'throughout' | null; reserved: number;
  witness: { a: Vec; b: Vec }; relation: string;
};

// Use the same stroke alphabet as the CAD preview. Only fixed glyphs are drawn.
// Unrepresentable component names use their letter key in the JSON legend.
const short = (n: number) => {
  const rounded = Number(n.toPrecision(7));
  return String(Number.isFinite(rounded) ? rounded : n).toUpperCase();
};
const position = (p: Vec) => p.map(v => short(v)).join('  ');
const label = (s: string, letter: string) => /^[a-zA-Z0-9 _.-]{1,18}$/.test(s) ? s.toUpperCase() : 'PART ' + letter;
const samples = 2;

function canvas(width: number, height: number) {
  const w = width*samples, h = height*samples;
  const data = new Uint32Array(w*h).fill(white);
  function box(x: number, y: number, dx: number, dy: number, color: number) {
    const left = Math.max(0, Math.round(x*samples)), right = Math.min(w, Math.round((x+dx)*samples));
    for (let j = Math.max(0,Math.round(y*samples)); j < Math.min(h, Math.round((y+dy)*samples)); j++) {
      data.fill(color,j*w+left,j*w+right);
    }
  }
  function dot(x: number, y: number, radius: number, color: number) {
    const cx = x*samples-0.5, cy = y*samples-0.5, r = radius*samples;
    for (let j = Math.max(0,Math.ceil(cy-r)); j <= Math.min(h-1,cy+r); j++) {
      const half = Math.sqrt(Math.max(0,r*r-(j-cy)**2));
      const left = Math.max(0,Math.ceil(cx-half)), right = Math.min(w,1+Math.floor(cx+half));
      if (left < right) data.fill(color,j*w+left,j*w+right);
    }
  }
  function line(x: number, y: number, dx: number, dy: number, size: number, color: number) {
    const n = Math.max(1,Math.ceil(Math.hypot(dx,dy)*samples));
    for (let k = 0; k <= n; k++) dot(x+dx*k/n, y+dy*k/n, size/2, color);
  }
  function text(value: string, x: number, y: number, size: number, color = ink, maxWidth = Infinity) {
    const unit = Math.min(size,maxWidth/(value.length*8));
    for (const ch of value) {
      for (const path of (glyphs[ch] ?? glyphs['?']!).split(' ')) {
        for (let i=2; i<path.length; i+=2) {
          const u = Number(path[i-2]), v = Number(path[i-1]);
          line(x+u*unit*0.88,y+v*unit,(Number(path[i])-u)*unit*0.88,(Number(path[i+1])-v)*unit,
            Math.max(1.45,1.17*unit),color);
        }
      }
      x += unit*8;
    }
  }
  function image(pixels: Uint32Array, left: number, top: number, dx: number) {
    for (let j=0; j<pixels.length/(dx*samples); j++) {
      data.set(pixels.subarray(j*dx*samples,(j+1)*dx*samples),(top*samples+j)*w+left*samples);
    }
  }
  function finish() {
    const pixels = new Uint32Array(width*height);
    for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
      const k = 2*y*w+2*x;
      const a = data[k]!, b = data[k+1]!, c = data[k+w]!, d = data[k+w+1]!;
      // Average four subpixels without cross-channel carries.
      const rb = ((a&0xff00ff)+(b&0xff00ff)+(c&0xff00ff)+(d&0xff00ff)+0x020002) >>> 2;
      const g = ((a&0xff00)+(b&0xff00)+(c&0xff00)+(d&0xff00)+0x200) >>> 2;
      pixels[y*width+x] = (rb&0xff00ff) | (g&0xff00);
    }
    return pixels;
  }
  return { box, dot, line, text, image, finish };
}

type Canvas = ReturnType<typeof canvas>;
type Camera = Awaited<ReturnType<typeof camera>>;

function classify(d: Diagram) {
  if (d.relation === 'intersecting') return 'COLLISION';
  if (d.result === 'unverified') return 'UNVERIFIED';
  if (d.relation === 'contact_or_overlap') return d.result === 'pass' ? 'NONPENETRATING' : 'CONTACT OR OVERLAP';
  return d.result === 'fail' ? 'GAP SHORTFALL' : 'CLEARANCE';
}

function legend(c: Canvas, d: Diagram, compact: boolean) {
  for (const [i,name] of d.names.entries()) {
    const x = compact ? 18+i*233 : 36+i*290, y = compact ? 19 : 86;
    const color = i ? orange : teal, letter = i ? 'B' : 'A';
    c.dot(x+7,y+5,compact?10:12,color);
    c.text(letter,x+3.5,y-0.5,1.35,white);
    c.text(label(name,letter),x+28,y,compact?1.35:1.65,ink,compact?186:245);
  }
}

function mark(c: Canvas, d: Diagram, cam: Camera, x: number, y: number) {
  const project = (p: Vec) => {
    const [a,b] = cam.project(p);
    return [x+(a+0.5)/samples,y+(b+0.5)/samples] as const;
  };
  const a = project(d.witness.a), b = project(d.witness.b);
  const dx = b[0]-a[0], dy = b[1]-a[1], color = statusColor[d.result];
  for (const p of [a,b]) {
    c.dot(...p,10,white);
    c.dot(...p,8,color);
    c.dot(...p,5,white);
  }
  if (Math.hypot(dx,dy) > 16) {
    c.line(...a,dx,dy,6,white);
    c.line(...a,dx,dy,2.5,color);
  }
  for (const p of [a,b]) c.dot(...p,3,color);
  return { a, b };
}

// Show travel as signed degrees or distance along the declared translation.
function travel(m: Motion, t: number) {
  return m.kind === 'rotation' ? short(m.angle_degrees*t)+' DEG' : short(Math.hypot(...m.offset_mm)*t)+' mm';
}

function axis(c: Canvas, view: SceneView) {
  const directions = {
    top: [[1,0],[0,-1],[0,0]], front: [[1,0],[0,0],[0,-1]],
    right: [[0,0],[1,0],[0,-1]], isometric: [[0.866,0.5],[0.866,-0.5],[0,-1]],
  };
  directions[view].forEach(([dx=0,dy=0],i) => {
    if (dx || dy) {
      c.line(49,501,dx*23,dy*23,1.8,muted);
      c.text('XYZ'[i]!,46+dx*34,496+dy*34,1.25,muted);
    }
  });
}

export async function reportImage(parts: ScenePart[], d: Diagram, motion: Motion | undefined, index: number, step: Step) {
  const [width,height] = reportSize;
  const c = canvas(width,height), color = statusColor[d.result];
  const cam = await camera(parts,d.view,motion,index,[d.t],742*samples,422*samples,step);
  const pixels = new Uint32Array(742*422*samples*samples).fill(paper);
  await cam.render(d.t,pixels);
  c.image(pixels,36,127,742);
  c.box(36,32,6,29,teal);
  c.text('ASSEMBLY',59,35,2.95);
  c.text('/  '+d.view.toUpperCase(),275,43,1.7,muted);
  c.text('OVERALL  '+d.overall.toUpperCase(),535,44,1.5,statusColor[d.overall],240);
  legend(c,d,false);
  axis(c,d.view);
  const projected = mark(c,d,cam,36,127);
  c.box(811,31,1,615,gray);
  c.text('FOCUS PAIR  /  '+d.result.toUpperCase(),847,43,1.55,color,315);
  c.text(classify(d),847,84,2.65,ink,316);
  c.box(847,128,316,1,gray);
  let gap = short(d.gap), limit = short(d.required);
  // Preserve the order even when the usual display precision hides it.
  if (gap === limit && d.gap !== d.required) {
    gap = String(d.gap).toUpperCase();
    limit = String(d.required).toUpperCase();
  }
  c.text('GAP AT POSE',847,159,1.6,muted);
  c.text(gap+' mm',847,192,3.6,color,312);
  c.text(d.touch?'CONTACT RULE':'REQUIRED GAP',847,260,1.6,muted);
  const rule = d.touch === 'throughout' ? 'TOUCH PERMITTED' : 'TOUCH AT '+d.touch?.toUpperCase();
  c.text(d.touch ? rule : d.required === 0 ? 'POSITIVE GAP' : limit+' mm',847,292,2.4,ink,316);
  const scale = 313/Math.max(d.gap,d.required,Number.MIN_VALUE);
  if (!d.touch && Number.isFinite(scale) && Math.max(d.gap,d.required)>0) {
    c.box(847,341,313,8,gray);
    c.box(847,341,d.gap*scale,8,color);
    c.box(846+d.required*scale,333,3,24,ink);
    c.text('BAR  GAP     TICK  REQUIRED',847,371,1.34,muted);
  } else {
    const detail = d.relation === 'intersecting' ? 'SOLID INTERSECTION' : d.touch ? 'NO OVERLAP PERMITTED' : 'SURFACE SEPARATION';
    c.text(detail,847,346,1.45,muted);
  }
  c.text('TOLERANCE RESERVE  '+short(d.reserved)+' mm',847,409,1.48,muted,316);
  c.box(847,449,316,1,gray);
  c.text('WITNESS XYZ  /  mm',847,478,1.58);
  for (const [i,p] of [d.witness.a,d.witness.b].entries()) {
    c.text(i?'B':'A',848,519+i*37,1.8,i?orange:teal);
    c.text(position(p),879,521+i*37,1.62,ink,287);
  }
  c.text('MARKERS CAN SHOW HIDDEN POINTS',847,621,1.29,muted,318);
  if (motion) {
    c.text('TRAVEL  '+travel(motion,d.t),36,575,1.65,ink,350);
    c.text('TOTAL  '+travel(motion,1),427,575,1.55,muted,350);
    const prefix = d.verified === null ? 'CONTINUOUS RANGE UNVERIFIED' : 'VERIFIED TO  '+travel(motion,d.verified);
    c.text(d.movingPair ? prefix : 'FIXED PAIR',36,606,1.45,d.verified === null ? muted : teal,380);
    c.text('DOT  /  SHOWN POSE',533,606,1.4,color);
    c.box(40,643,732,6,gray);
    if (d.movingPair && d.verified !== null) c.box(40,643,d.verified*732,6,teal);
    c.dot(40+d.t*732,646,9,color);
  } else {
    c.text('STATIC POSE',36,587,1.7);
    c.text('DIMENSIONS IN MILLIMETERS',36,622,1.4,muted);
  }
  const rgb = c.finish(), rows = Buffer.alloc((1+3*width)*height);
  for (const [i,v] of rgb.entries()) {
    const k = 1+3*i+Math.floor(i/width);
    rows[k]=v>>>16; rows[k+1]=v>>>8; rows[k+2]=v;
  }
  await step();
  return { png: await encode(rows,width,height,step), projected, pixels_per_mm: cam.scale/samples };
}

export function schedule(motion: Motion, t: number) {
  // Subsequent revolutions retrace the same geometry. Include the exact
  // observation in addition to regular samples so narrow events are visible.
  const end = motion.kind === 'rotation' && Math.abs(motion.angle_degrees)>360 ? 360/Math.abs(motion.angle_degrees) : 1;
  const times = Array.from({length:25},(_,i)=>i/24*end);
  if (!times.includes(t)) times.push(t);
  return times.sort((a,b)=>a-b);
}

export async function motionImage(parts: ScenePart[], d: Diagram, motion: Motion, index: number, step: Step, maxBytes: number) {
  const times = schedule(motion,d.t);
  const [width,height] = movieSize;
  const cam = await camera(parts,d.view,motion,index,times,width*samples,352*samples,step);
  const pixels = new Uint32Array(width*352*samples*samples);
  const gif = new Gif(width,height,maxBytes);
  for (const t of times) {
    await step();
    const c = canvas(width,height);
    pixels.fill(paper);
    await cam.render(t,pixels);
    c.image(pixels,0,49,width);
    legend(c,d,true);
    c.text(d.view.toUpperCase(),550,20,1.4,muted);
    const marked = t === d.t || !d.movingPair;
    if (marked) mark(c,d,cam,0,49);
    c.text(travel(motion,t),20,416,1.6,ink,248);
    c.text(marked?classify(d):'SAMPLED POSE',375,416,1.55,marked?statusColor[d.result]:muted,306);
    const end = times.at(-1)!;
    c.box(20,445,664,4,gray);
    c.box(20,445,664*(t/end),4,ink);
    if (d.movingPair) c.dot(20+664*(d.t/end),447,6,statusColor[d.result]);
    gif.add(c.finish(),t===d.t?85:t===0||t===end?36:9);
  }
  await step();
  return { gif: gif.finish(), times };
}
