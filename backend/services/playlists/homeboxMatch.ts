import { isRecord } from "../../../lib/isRecord.ts";
import type { PlaylistTrack, PlaylistTrackInput } from "./playlistTracks.ts";

type VideoTrack = Partial<PlaylistTrack>;
export type LocalFile = {
  tid: number;
  aid: number | null;
  source: string;
  path: string;
  ms: number | null;
  artist: string;
  title: string;
  mbid: string | null;
  artistMbid: string | null;
  albumMbid: string | null;
  album: string | null;
  n: number;
};
type Job = { status?: string; trackMbid?: string | null };

// Artist spellings shared with the regional tagger. Never transliterate arbitrary names.
const aliases = new Map([
  ["боро първи", "boro purvi"],
  ["жлъч", "jluch"],
  ["явката длг", "qvkata dlg"],
  ["григовор", "grigovor"],
  ["гена", "gena"],
  ["fø", "f.o."],
]);

function key(value?: string | null) {
  return (value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[’‘']/g, "")
    .replace(/[‐‑–—]/g, "-")
    .replace(/\s+/g, " ");
}

function identity(artist?: string, title?: string) {
  const names = key(artist).split(/\s*,\s*|\s+&\s+|\s*\/\s*|\s+(?:feat|ft)\.?\s+/);
  const version = key(title).replaceAll("[", "(").replaceAll("]", ")");
  return JSON.stringify([names.map((name) => aliases.get(name) ?? name), version]);
}

// Compare a Cyrillic title with its Latin spelling only under the same
// complete artist credit. Keep word boundaries and every version qualifier.
const latinLetters = "a b v g d e zh z i y k l m n o p r s t u f h ts ch sh sht a y yu ya".split(
  " ",
);
const letters = new Map([..."абвгдежзийклмнопрстуфхцчшщъьюя"].map((c, i) => [c, latinLetters[i]]));
function romanized(title: string) {
  return key(title).replace(/[а-я]/g, (c) => letters.get(c) ?? c);
}

function videoParts(raw: string): [string, string] | undefined {
  const parts = raw.split(/\s+[-‐‑–—]\s+/u);
  if (
    parts.length !== 2 ||
    !parts[0] ||
    !parts[1] ||
    !/\p{L}/u.test(parts[0]) ||
    !/[\p{L}\p{N}]/u.test(parts[1])
  )
    return;
  return [parts[0], parts[1]];
}

function request(track: VideoTrack): [string, string] | undefined {
  if (!track.trackName) return;
  const artists = track.youtubeCredit;
  if (!Array.isArray(artists)) return;
  if (artists.length) {
    if (
      artists[0] !== track.artistName ||
      artists.some((name) => typeof name !== "string" || !name.trim())
    )
      return;
    return [artists.join(", "), track.trackName];
  }
  // An empty credit denotes a video. Its channel is often the uploader.
  const parts = videoParts(key(track.youtubeOriginal?.trackName ?? track.trackName));
  if (!parts) return;
  const title = parts[1].replace(
    / [([] *(?:official (?:music video|hd video|video|audio)|music video|lyrics|lyric video|audio only|видео) *[)\]]$/,
    "",
  );
  if (!/\p{L}/u.test(parts[0]) || !/[\p{L}\p{N}]/u.test(title)) return;
  return [parts[0], title];
}

// Aurral stores only the lead artist on the playlist. Check a collaboration
// against the file, allowing the lead-only tags that stock Aurral accepts.
export function compatibleCredit(track: VideoTrack, artist: string) {
  if (!track.youtubeCredit?.length) return true;
  const wanted = request(track);
  if (!wanted) return false;
  const credit = identity(artist, "");
  return credit === identity(wanted[0], "") || credit === identity(track.artistName, "");
}

// A cached lookup is weaker evidence than an unchanged, verified direct link.
// The extra half-second covers source rounding only for an existing link.
function sameAlbum(old: VideoTrack, file: LocalFile, repair: boolean) {
  if (old.albumMbid && old.albumMbid === file.albumMbid) return true;
  return !repair && old.albumName && key(old.albumName) === key(file.album);
}

export function corroborates(track: VideoTrack, old: VideoTrack, file: LocalFile, repair = false) {
  if (!track.durationMs) return false;
  if (!old.artistMbid || old.artistMbid !== file.artistMbid || !file.ms) return false;
  if (track.artistMbid && track.artistMbid !== file.artistMbid) return false;
  if (identity(track.artistName, track.trackName) !== identity(file.artist, file.title))
    return false;
  if (!compatibleCredit(track, file.artist)) return false;
  return (
    Boolean(sameAlbum(old, file, repair)) &&
    Math.abs(file.ms - track.durationMs) <= (repair ? 1000 : 1500)
  );
}

const positiveMs = (ms: number | null | undefined): ms is number =>
  Number.isSafeInteger(ms) && Number(ms) > 0;
const sameRecording = (a: PlaylistTrackInput, b: PlaylistTrackInput) =>
  a.artistName === b.artistName && a.trackName === b.trackName && a.durationMs === b.durationMs;

function matchesReview(
  file: LocalFile,
  spec: Record<string, unknown>,
  track: VideoTrack,
  row: Record<string, unknown>,
) {
  return (
    (!track.trackMbid || track.trackMbid === file.mbid) &&
    file.aid &&
    row.albumName === track.albumName &&
    file.ms === spec.ms &&
    file.artist === spec.artist &&
    file.title === spec.title &&
    file.mbid === spec.mbid
  );
}

export function ownerReviews(rows: Record<string, unknown>[], owner: unknown) {
  const byVideo = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (
      typeof owner !== "number" ||
      !Number.isSafeInteger(owner) ||
      owner <= 0 ||
      row.owner !== owner ||
      typeof row.youtubeId !== "string" ||
      !row.youtubeId
    )
      continue;
    if (byVideo.has(row.youtubeId)) throw new Error("Duplicate reviewed YouTube ID");
    byVideo.set(row.youtubeId, row);
  }
  return byVideo;
}

// A reviewed choice can distinguish an uploader, alternate spelling or specific
// mix that would be unsafe to infer. Never use playlist position as identity.
export function reviewedMatcher(
  files: LocalFile[],
  rows: Record<string, unknown>[],
  owner: unknown,
) {
  const byVideo = ownerReviews(rows, owner);
  const byPath = new Map(files.map((file) => [file.path, file]));
  return (track: VideoTrack) => {
    if (!track.sourceVideoId || !positiveMs(track.durationMs)) return;
    const row = byVideo.get(track.sourceVideoId);
    if (
      !row ||
      !sameRecording(row, { ...track, ...track.youtubeOriginal }) ||
      !Array.isArray(track.youtubeCredit) ||
      JSON.stringify(track.youtubeCredit) !== JSON.stringify(row.youtubeCredit) ||
      !isRecord(row.file) ||
      typeof row.file.path !== "string"
    )
      return;
    const file = byPath.get(row.file.path);
    if (
      file &&
      matchesReview(file, row.file, track, row) &&
      reviewedDuration(track.durationMs, file.ms, row)
    )
      return file;
  };
}

export function reviewedDuration(ms: number, actual: number | null, row?: Record<string, unknown>) {
  return positiveMs(actual) && (Math.abs(actual - ms) <= 4000 || row?.approvedAlternative === true);
}

function compatibleIds(
  track: VideoTrack,
  file: LocalFile,
  previous?: VideoTrack,
  job?: Job | null,
) {
  const ids = [track.trackMbid, previous?.trackMbid, job?.trackMbid, file.mbid];
  return new Set(ids.filter(Boolean)).size <= 1;
}

export function matcher(
  files: LocalFile[],
  reviewed: (track: VideoTrack) => LocalFile | undefined = () => undefined,
) {
  const index = Map.groupBy(files, (file) => identity(file.artist, file.title));
  const latin = Map.groupBy(files, (file) => identity(file.artist, romanized(file.title)));

  function inferred(track: VideoTrack) {
    const wanted = request(track);
    if (!wanted) return;
    const id = identity(...wanted);
    const primary = identity(track.artistName, track.trackName);
    // Keep the native lead-only result when both forms exist.
    if (primary !== id && index.has(primary)) return;
    let copies = index.get(id);
    if (!copies && /[а-я]{4}/i.test(wanted[1])) {
      copies = latin.get(identity(wanted[0], romanized(wanted[1])));
      if (copies?.some((file) => /[а-я]/i.test(file.title))) return;
    }
    return copies?.length === 1 ? copies[0] : undefined;
  }
  function acceptable(file: LocalFile, ms: number) {
    return file.n === 1 && file.ms && Math.abs(file.ms - ms) <= 1000;
  }
  function reviewedChoice(
    file: LocalFile,
    track: VideoTrack,
    previous?: VideoTrack,
    job?: Job | null,
  ) {
    if (!previous) return file;
    if (!sameRecording(previous, track)) return;
    if (previous.trackMbid && previous.trackMbid !== file.mbid) return;
    if (job?.trackMbid && job.trackMbid !== file.mbid) return;
    return file;
  }
  function canReplace(previous?: VideoTrack, job?: Job | null) {
    return !previous || (!previous.libraryTrackId && job?.status === "failed");
  }
  return (track: VideoTrack, previous?: VideoTrack, job?: Job | null) => {
    if (track.libraryTrackId || track.canonicalJobId || !positiveMs(track.durationMs)) return;
    if (!canReplace(previous, job)) return;
    const selected = reviewed(track);
    if (selected) return reviewedChoice(selected, track, previous, job);
    const file = inferred(track);
    if (file && acceptable(file, track.durationMs) && compatibleIds(track, file, previous, job))
      return file;
  };
}
