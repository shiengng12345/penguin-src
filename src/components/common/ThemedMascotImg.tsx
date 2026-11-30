import type { ImgHTMLAttributes } from "react";

/** The penguin's characters (public/mascots/, transparent PNGs). penguin.png stays the brand mark only. */
export type MascotPose = "wave" | "ski" | "umbrella" | "backpack" | "cheer" | "explorer" | "snowball";

/** wave: hello / nothing here yet · ski: loading, in progress · umbrella: a problem, blocked, offline, protected ·
 *  backpack: getting started, steps · cheer: done, connected · explorer: search, logs, nothing found ·
 *  snowball: an action, send, SASE. */
export const mascotSrc = (pose: MascotPose): string => `/mascots/${pose}.png`;

type ThemedMascotImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> &
  ({ /** The mascot asset path, e.g. "/mascot/penguin/send.png". */ base: string; pose?: never } | { pose: MascotPose; base?: never });

// The penguin mascot image. Every theme uses the penguin art.
export function ThemedMascotImg({ base, pose, ...rest }: ThemedMascotImgProps) {
  return <img {...rest} src={pose ? mascotSrc(pose) : base} />;
}
