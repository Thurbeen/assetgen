import type * as Three from "three";

export const SPEEDS = [1, 0.5, 0.25] as const;
const FRAME_RATES = [24, 25, 30, 60];
const USUAL_FRAME_RATE = 30;
const WHOLE_FRAME_TOLERANCE = 0.01;

export type Moment = {
  chosen: number | undefined;
  isPlaying: boolean;
  seconds: number;
  duration: number;
  loops: boolean;
  speed: number;
};

export type HeldClip = Pick<Moment, "seconds" | "isPlaying" | "loops"> & { name: string; nth: number };

const alikeBefore = (names: string[], index: number) =>
  names.slice(0, index).filter((name) => name === names[index]).length;
export const nameOfClip = (names: string[], index: number): Pick<HeldClip, "name" | "nth"> | undefined => {
  const name = names[index];
  return name === undefined ? undefined : { name, nth: alikeBefore(names, index) };
};
export const indexOfClip = (names: string[], { name, nth }: Pick<HeldClip, "name" | "nth">): number =>
  names.findIndex((each, index) => each === name && alikeBefore(names, index) === nth);

let speed: number = SPEEDS[0];

const isWhole = (frames: number) => Math.abs(frames - Math.round(frames)) < WHOLE_FRAME_TOLERANCE;

export function frameRateOf(keyTimes: number[]): number {
  return FRAME_RATES.find((rate) => keyTimes.every((time) => isWhole(time * rate))) ?? USUAL_FRAME_RATE;
}

const loopsInFile = ({ userData }: Three.AnimationClip): boolean =>
  typeof userData?.loop === "boolean" ? userData.loop : true;

export function clipPlayer(three: typeof Three, model: Three.Object3D, clips: Three.AnimationClip[]) {
  const mixer = new three.AnimationMixer(model);
  const rates = clips.map(({ tracks }) => frameRateOf(tracks.flatMap(({ times }) => [...times])));
  let chosen: number | undefined;
  let isPlaying = false;
  let seconds = 0;
  let loops = clips[0] ? loopsInFile(clips[0]) : true;

  const durationOf = () => clips[chosen ?? 0]?.duration ?? 0;

  const goTo = (moment: number) => {
    if (chosen === undefined) choose(0);
    const clip = clips[chosen ?? 0];
    if (!clip) return;
    seconds = three.MathUtils.clamp(moment, 0, clip.duration);
    mixer.clipAction(clip).time = seconds;
    mixer.update(0);
  };

  const choose = (index: number) => {
    const clip = clips[index];
    if (!clip) return;
    if (index !== (chosen ?? 0)) loops = loopsInFile(clip);
    chosen = index;
    mixer.stopAllAction();
    mixer.clipAction(clip).play();
  };

  return {
    moment: (): Moment => ({ chosen, isPlaying, seconds, duration: durationOf(), loops, speed }),
    play(index: number) {
      choose(index);
      goTo(0);
      isPlaying = true;
    },
    toggle() {
      const isOver = seconds >= durationOf();
      goTo(isPlaying || !isOver ? seconds : 0);
      isPlaying = !isPlaying;
    },
    seek(moment: number) {
      isPlaying = false;
      goTo(moment);
    },
    step(frames: number) {
      isPlaying = false;
      const rate = rates[chosen ?? 0] ?? USUAL_FRAME_RATE;
      goTo((Math.round(seconds * rate) + frames) / rate);
    },
    toggleLoop() {
      loops = !loops;
    },
    setSpeed(chosenSpeed: number) {
      speed = chosenSpeed;
    },
    rest() {
      mixer.stopAllAction();
      chosen = undefined;
      isPlaying = false;
      seconds = 0;
    },
    follow(index: number, held: HeldClip) {
      if (index !== chosen) choose(index);
      goTo(held.seconds);
      loops = held.loops;
      isPlaying = held.isPlaying;
    },
    advance(elapsed: number) {
      const duration = durationOf();
      const next = seconds + elapsed * speed;
      if (next < duration) return goTo(next);
      isPlaying = loops && duration > 0;
      goTo(isPlaying ? next % duration : duration);
    },
  };
}

export type ClipPlayer = ReturnType<typeof clipPlayer>;
