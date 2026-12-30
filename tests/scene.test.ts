import { describe, expect, it } from 'vitest';
import { camera, poseAt, sceneViews, type ScenePart, type SceneView } from '../src/cad/scene.js';
import { placeSolid, prepareSolid } from '../src/cad/solid.js';
import type { Vec } from '../src/cad/triangle-distance.js';
import { getFixture } from '../src/fixtures.js';

const solid = prepareSolid(getFixture('cube.stl')!.data);
const part = (role: ScenePart['role'], position: Vec = [0,0,0]): ScenePart =>
  ({ role, solid, pose: { pivot: [0,0,0], axis: [0,0,1], angle_degrees: 0, position } });
const step = async () => {};
const size = 200, paper = 0xf4f8fc;
type Camera = Awaited<ReturnType<typeof camera>>;
async function frame(scene: Camera, t = 0) {
  const pixels = new Uint32Array(size*size).fill(paper);
  await scene.render(t,pixels);
  return pixels;
}
function sample(scene: Camera, pixels: Uint32Array, p: Vec) {
  const [x,y] = scene.project(p);
  return pixels[Math.round(y)*size + Math.round(x)]!;
}
const still = (parts: ScenePart[], view: SceneView = 'top') => camera(parts,view,undefined,-1,[0],size,size,step);
const teal = (rgb: number) => (rgb & 255) > 2*(rgb >> 16);
const orange = (rgb: number) => (rgb >> 16) > 2*(rgb & 255);

describe('assembly scene', () => {
  it('places all witnesses in the same orthographic coordinate system as the mesh', async () => {
    for (const [view, right, up] of [
      ['top', [20,10,10], [10,20,10]], ['front', [20,10,10], [10,10,20]], ['right', [10,20,10], [10,10,20]],
    ] as const) {
      const scene = await still([part('a')],view);
      expect(scene.scale).toBeCloseTo(8.4);
      expect(scene.project([...right]).slice(0,2)).toEqual([183.5,99.5]);
      expect(scene.project([...up]).slice(0,2)).toEqual([99.5,15.5]);
      const pixels = await frame(scene);
      expect(pixels.filter(p => p !== paper)).toHaveLength(168*168);
      expect(pixels.every(p => p === paper || teal(p))).toBe(true);
    }
  });

  it('computes isometric face shading and preserves both part colors and neutral context', async () => {
    const scene = await still([part('a'),part('b',[48,0,0]),part('other',[96,0,0])],'isometric');
    const pixels = await frame(scene);
    expect(new Set(pixels.filter(teal)).size).toBe(3);
    expect(new Set(pixels.filter(orange)).size).toBe(3);
    expect(new Set(pixels).size).toBe(10);
    expect(pixels[0]).toBe(paper);
    expect(pixels).toEqual(await frame(scene));
  });

  it('interpolates depth across crossing inclined faces independently of draw order', async () => {
    const parts = [part('a'),part('b')];
    for (const p of parts) {
      p.pose.pivot = [10,10,10];
      p.pose.axis = [0,1,0];
      p.pose.angle_degrees = p.role === 'a' ? 25 : -25;
    }
    for (const order of [parts,[...parts].reverse()]) {
      const scene = await still(order);
      const pixels = await frame(scene);
      expect(teal(sample(scene,pixels,[-4,0,0]))).toBe(true);
      expect(orange(sample(scene,pixels,[4,0,0]))).toBe(true);
    }
  });

  it('keeps a fixed camera and the static depth buffer as a slider moves in front of and behind a part', async () => {
    const motion = { kind: 'translation', offset_mm: [60,0,60] } as const;
    const scene = await camera([part('b',[-30,0,-30]),part('a')],'top',
      { kind: motion.kind, offset_mm: [...motion.offset_mm] },0,[0,0.4,0.6,1],size,size,step);
    const back = await frame(scene,0.4), front = await frame(scene,0.6);
    expect(teal(sample(scene,back,[10,10,0]))).toBe(true);
    expect(orange(sample(scene,front,[10,10,0]))).toBe(true);
    expect(sample(scene,back,[25,10,0])).toBe(paper);
    expect(orange(sample(scene,back,[-5,10,0]))).toBe(true);
    expect(orange(sample(scene,front,[25,10,0]))).toBe(true);
    expect(back).toEqual(await frame(scene,0.4));
  });

  it('includes intermediate signed turns in the frame and agrees with the measured pivot transform', async () => {
    const rotating = part('a',[12,34,0]);
    rotating.pose.pivot = [-40,10,0];
    const motion = { kind: 'rotation', angle_degrees: -720 } as const;
    const times = [0,0.125,0.25,0.375,1];
    const scene = await camera([rotating],'top',motion,0,times,size,size,step);
    const pose = poseAt(rotating.pose,motion,0.125);
    expect(pose.angle_degrees).toBe(-90);
    const bounds = placeSolid(solid,pose)!.tree;
    expect(bounds.min[1]).toBeCloseTo(-26);
    expect(bounds.max[1]).toBeCloseTo(-6);
    expect(scene.scale).toBeCloseTo(1.4);
    const pixels = await frame(scene,0.125);
    expect(teal(sample(scene,pixels,[12,-16,10]))).toBe(true);
    expect(sample(scene,pixels,[62,34,10])).toBe(paper);
    expect(await frame(scene,0)).toEqual(await frame(scene,1));
  });

  it('rejects invalid placements and propagates cancellation during setup and rasterization', async () => {
    for (const change of [{ axis: [0,0,0] }, { position: [1e20,0,0] }, { angle_degrees: Infinity }]) {
      const p = part('a');
      Object.assign(p.pose, change);
      await expect(still([p])).rejects.toMatchObject({ code: 'CAD_VISUAL_INVALID' });
    }
    for (const view of sceneViews) {
      const reason = new Error('cancelled');
      const stop = async () => { throw reason; };
      await expect(camera([part('a')],view,undefined,-1,[0],size,size,stop)).rejects.toBe(reason);
      let active = false;
      const scene = await camera([part('a')],view,undefined,-1,[0],size,size,async () => { if (active) await stop(); });
      active = true;
      await expect(frame(scene)).rejects.toBe(reason);
    }
  });
});
