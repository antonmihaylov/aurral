import path from "node:path";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { asAppError } from "../../../lib/errors.ts";
import type { DownloadJob } from "../downloadJobs/downloadTracker.ts";
import type { StaticPlaylist } from "./flowPlaylistConfig.ts";
import type { PlaylistTrack } from "./playlistTracks.ts";
import type { LocalFile } from "./homeboxMatch.ts";
import fs from "node:fs/promises";
import { db } from "../../config/db-sqlite.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { getActiveDownloadAttemptId } from "../downloadJobs/downloadCancellation.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { findLibraryCopies } from "../libraryTrackLookup.ts";
import { libraryFolderOwner } from "../libraryFolders.ts";
import { filterBlockedArtistsForUser } from "../discovery/feedback.ts";
import { compareSongs } from "../trackMatching/songIdentity.ts";
import { MATCH_POLICY } from "../trackMatching/nativeMatcher.ts";
import { pickPinnedLibraryPath, pinnedLibraryPath, pinnedLibraryPaths } from "./libraryTrackPin.ts";
import {
  buildCoreTrackIdentity,
  buildImportTrackIdentity,
  recordingsConflict,
} from "./playlistTracks.ts";
import {
  compatibleCredit,
  corroborates,
  matcher,
  ownerReviews,
  reviewedDuration,
  reviewedMatcher,
} from "./homeboxMatch.ts";

type Existing = StaticPlaylist["tracks"][number];

async function reviewRows() {
  const json = await fs
    .readFile(path.join(resolveAurralDataDir(), "homebox-youtube-matches.json"), "utf8")
    .catch((error) => {
      if (asAppError(error)?.code === "ENOENT") return "[]";
      throw error;
    });
  // SyntaxError can quote private metadata in the playlist's sync error.
  let rows: unknown;
  try {
    rows = JSON.parse(json);
    if (!Array.isArray(rows)) throw new TypeError();
  } catch {
    throw new Error("Invalid Homebox YouTube matching rules.");
  }
  return rows.filter(isRecord);
}

async function reviews(files: LocalFile[], owner: unknown) {
  return reviewedMatcher(files, await reviewRows(), owner);
}

const withinSecond = (actual: number | null | undefined, expected: number) =>
  actual != null && actual > 0 && Math.abs(actual - expected) <= 1000;

function isPinned(file: LocalFile) {
  return pinnedLibraryPath({ libraryTrackId: file.tid, libraryAlbumId: file.aid }) === file.path;
}

async function usable(
  file: Pick<LocalFile, "artist" | "artistMbid" | "path" | "source"> | undefined,
  owner: unknown,
) {
  if (!file || !["readonly", "aurral"].includes(file.source)) return false;
  if (
    owner != null &&
    !filterBlockedArtistsForUser(String(owner), [
      { artistName: file.artist, artistMbid: file.artistMbid },
    ]).length
  )
    return false;
  return (
    libraryFolderOwner(file.path) === file.source &&
    (await fs.realpath(file.path).catch(() => null)) === file.path &&
    (await fs.stat(file.path).catch(() => null))?.isFile() &&
    (await fs.access(file.path, fs.constants.R_OK).then(
      () => true,
      () => false,
    ))
  );
}

type FileEntry = {
  path: string;
  artist: string;
  title: string;
  durationMs?: number;
  album?: string;
  mbid?: string;
};

function wrongCut(track: PlaylistTrack, job: DownloadJob, live: FileEntry) {
  const ms = track.durationMs;
  return (
    track.libraryTrackId &&
    ms &&
    ms > 0 &&
    live.durationMs &&
    live.durationMs > 0 &&
    Math.abs(live.durationMs - ms) > MATCH_POLICY.maxDurationGapMs &&
    withinSecond(job.durationMs, ms) &&
    !recordingsConflict(track, job) &&
    buildCoreTrackIdentity(track) === buildCoreTrackIdentity(job)
  );
}

function sameCut(
  track: PlaylistTrack,
  job: DownloadJob,
  file: Pick<LocalFile, "artist" | "title" | "aid" | "tid">,
) {
  if (file.tid === track.libraryTrackId && file.aid === track.libraryAlbumId) return true;
  // Crossing IDs requires independent agreement on recording and credits.
  const guest = track.trackName.match(/ \(feat\. ([^()]+)\)$/i)?.[1];
  return (
    track.trackMbid &&
    track.trackMbid === job.trackMbid &&
    file.title === track.trackName &&
    (file.artist === track.artistName || (guest && file.artist === track.artistName + ", " + guest))
  );
}

export async function exportReviews(owner: unknown) {
  return ownerReviews(await reviewRows(), owner);
}

function approvedExport(
  track: PlaylistTrack,
  row: Record<string, unknown> | undefined,
  file: CompletedFile,
) {
  const spec = row?.file;
  return (
    row?.approvedAlternative === true &&
    row.albumName === track.albumName &&
    (!track.trackMbid || track.trackMbid === file.trackMbid) &&
    isRecord(spec) &&
    spec.path === file.path &&
    spec.ms === file.ms &&
    spec.artist === file.artist &&
    spec.title === file.title &&
    spec.mbid === file.trackMbid
  );
}

function sameRecordingExport(track: PlaylistTrack, file: CompletedFile) {
  return Boolean(
    track.durationMs &&
    file.ms &&
    Math.abs(track.durationMs - file.ms) <= MATCH_POLICY.maxDurationGapMs &&
    !recordingsConflict(track, file) &&
    ((track.trackMbid && track.trackMbid === file.trackMbid) ||
      (track.artistName.toLowerCase() === file.artist.toLowerCase() &&
        compareSongs(
          { title: track.trackName, durationMs: track.durationMs },
          { title: file.title, durationMs: file.ms },
        ) === "same")),
  );
}

// Before the first source refresh, existing direct links have no upstream video ID.
// Validate their current file for export only. Never assign an ID or select a new file.
function legacyExport(
  track: PlaylistTrack,
  live: FileEntry,
  rules: ReturnType<typeof ownerReviews>,
) {
  if (track.sourceVideoId) return false;
  const file = completedFile.get(live.path);
  if (!file || file.tid !== track.libraryTrackId || file.aid !== track.libraryAlbumId) return false;
  const matches = [...rules.values()].filter(
    (row) =>
      row.artistName === track.artistName &&
      row.trackName === track.trackName &&
      row.durationMs === track.durationMs &&
      isRecord(row.file),
  );
  return matches.length
    ? matches.length === 1 && approvedExport(track, matches[0], file)
    : sameRecordingExport(track, file);
}

// A rescan can change the preferred file without another playlist sync.
function exportRule(track: PlaylistTrack, live: FileEntry, rules: ReturnType<typeof ownerReviews>) {
  const rule = rules.get(track.sourceVideoId ?? "");
  if (!rule || !isRecord(rule.file)) return;
  if (
    rule.file.path !== live.path ||
    rule.file.ms !== live.durationMs ||
    rule.durationMs !== track.durationMs
  )
    throw new Error("The reviewed YouTube file changed. Sync the playlist before exporting.");
  return rule;
}

function checkDirectExport(
  track: PlaylistTrack,
  live: FileEntry,
  rules: ReturnType<typeof ownerReviews>,
) {
  const rule = exportRule(track, live, rules);
  if (
    track.durationMs &&
    live.durationMs &&
    !reviewedDuration(track.durationMs, live.durationMs, rule)
  ) {
    if (legacyExport(track, live, rules)) return;
    throw new Error("Missing approval for a reviewed YouTube alternative.");
  }
}

// A scan can merge different cuts into one album slot, or move the job's
// file to another track. Resolve each occurrence without changing its link.
export async function exportRecording(
  track: PlaylistTrack,
  job: DownloadJob | undefined,
  live: FileEntry,
  owner: unknown,
  rules: ReturnType<typeof ownerReviews>,
) {
  if (!track.canonicalJobId) {
    checkDirectExport(track, live, rules);
    return live;
  }
  if (
    job?.id !== track.canonicalJobId ||
    job.status !== "done" ||
    !job.finalPath ||
    /[\r\n]/.test(job.finalPath) ||
    job.finalPath === live.path ||
    !wrongCut(track, job, live)
  )
    return live;
  const file = completedFile.get(job.finalPath);
  if (!file || !matchesExport(track, job, file) || !(await usable(file, owner))) return live;
  return exportEntry(file, live);
}

function exportEntry(file: CompletedFile, live: FileEntry) {
  return {
    path: file.path,
    durationMs: file.ms ?? undefined,
    artist: (file.artist || live.artist).replace(/[\r\n]+/g, " "),
    title: (file.title || live.title).replace(/[\r\n]+/g, " "),
    ...(file.album && { album: file.album }),
    ...(file.trackMbid && { mbid: file.trackMbid }),
  };
}

type CompletedFile = Omit<LocalFile, "n" | "mbid" | "albumMbid"> & { trackMbid: string | null };
function matchesExport(track: PlaylistTrack, job: DownloadJob, file: CompletedFile) {
  return (
    track.durationMs &&
    withinSecond(file.ms, track.durationMs) &&
    !recordingsConflict(track, file) &&
    !recordingsConflict(job, file) &&
    sameCut(track, job, file)
  );
}

const completedFile = db.prepare<[string], CompletedFile>(`
    SELECT f.track_id tid, f.album_id aid, f.source, f.path, f.duration_ms ms,
           coalesce(nullif(f.artist_tag,''), t.artist_name) artist, t.title,
           t.mbid trackMbid, t.artist_mbid artistMbid, a.title album
    FROM library_media_files f JOIN library_tracks t ON t.id=f.track_id
    LEFT JOIN library_albums a ON a.id=f.album_id
    WHERE f.path=? AND f.available=1 AND f.source IN ('readonly','aurral')
  `);

// setPending can clear startedAt and stagingPath after an attempt.
function untouched(job: DownloadJob) {
  return (
    !getActiveDownloadAttemptId(job.id) &&
    !job.quickSearchedSources.length &&
    ![
      job.error,
      job.startedAt,
      job.retryCycle,
      job.downloadSource,
      job.downloadClient,
      job.downloadClientId,
      job.stagingPath,
      job.heldForReview,
      job.albumGrabAttempted,
      job.albumGrabFailures,
      job.remoteUsername,
      job.remoteFilename,
      job.slskdSearchId,
      job.slskdBatchId,
      job.releaseGuid,
      job.externalPath,
    ].some(Boolean)
  );
}

function ownedJob(job: DownloadJob, playlistId: string) {
  return (
    job.playlistType === "library" &&
    job.startedByPlaylist === playlistId &&
    !job.upgradeForJobId &&
    !job.manualReplacementSearch &&
    !job.requestGroupId &&
    !job.finalPath
  );
}

function canDetach(
  old: Existing,
  playlistId: string,
  current: Existing[],
  tracks: PlaylistTrack[],
  verify = false,
) {
  const job = downloadTracker.getJob(old.canonicalJobId);
  if (!job || !ownedJob(job, playlistId) || !dbOps.getSettings().playlistWorker.paused)
    return false;
  if (job.status === "pending")
    return (
      job.trackMbid === old.trackMbid &&
      job.requestKind === "track" &&
      untouched(job) &&
      current.filter((t) => t.canonicalJobId === job.id).length === 1
    );
  // Never resolve a held job. Only split off a different recording when
  // the original version remains in this same incoming playlist.
  return (
    job.status === "blocked" &&
    recordingsConflict(job, old) &&
    current.some(
      (other) =>
        other.canonicalJobId === job.id &&
        other.trackMbid === job.trackMbid &&
        other.durationMs !== old.durationMs &&
        tracks.some(
          (t) =>
            (!verify || t.canonicalJobId === job.id) &&
            buildImportTrackIdentity(t) === buildImportTrackIdentity(other) &&
            t.durationMs === other.durationMs &&
            !recordingsConflict(t, other),
        ),
    )
  );
}

async function recover(track: PlaylistTrack, old: Existing, files: LocalFile[], owner: unknown) {
  const copies = files.filter((f) => f.mbid === old.trackMbid);
  const first = copies[0];
  if (
    !first?.aid ||
    !copies.every(
      (f) => f.tid === first.tid && f.aid === first.aid && corroborates(track, old, f, true),
    )
  )
    return;
  const pin = { libraryTrackId: first.tid, libraryAlbumId: first.aid };
  const path = pinnedLibraryPath(pin);
  if (
    !(await usable(
      copies.find((f) => f.path === path),
      owner,
    ))
  )
    return;
  return pin;
}

// Reserve direct links before Aurral assigns jobs by artist and title alone.
export async function preserveLocal(
  tracks: PlaylistTrack[],
  current: Existing[],
  owner: unknown,
  playlistId: string,
) {
  const reserved = new Set<number>();
  const repairs = new Map<number, Existing>();
  const selections = new Map<number, { file: LocalFile; jobId?: string }>();
  const byName = Map.groupBy(current, buildCoreTrackIdentity);
  const paths = pinnedLibraryPaths(current.filter((t) => !t.canonicalJobId));
  const files = localFiles();
  const reviewed = await reviews(files, owner);
  const byPath = new Map(files.map((file) => [file.path, file]));
  // Give explicit albums first claim without changing playlist order.
  const ordered = [...tracks.entries()].sort(
    ([, a], [, b]) => Number(!a.albumName) - Number(!b.albumName),
  );
  function previousGroup(track: PlaylistTrack) {
    const group = byName.get(buildCoreTrackIdentity(track));
    if (group || !track.youtubeOriginal) return group;
    // Before upstream stored video IDs, direct links used the channel and full title.
    const legacy = byName.get(buildCoreTrackIdentity(track.youtubeOriginal));
    if (
      legacy?.length === 1 &&
      legacy[0]?.libraryTrackId &&
      !legacy[0].canonicalJobId &&
      !legacy[0].sourceVideoId
    )
      return legacy;
  }
  function previousTrack(track: PlaylistTrack, group: Existing[]) {
    const candidates = group.filter(
      (old) =>
        old.durationMs === track.durationMs &&
        (!track.albumMbid || !old.albumMbid || track.albumMbid === old.albumMbid) &&
        !recordingsConflict(old, track),
    );
    const exact = candidates.filter(
      (old) => buildImportTrackIdentity(old) === buildImportTrackIdentity(track),
    );
    const matches = track.albumName || exact.length ? exact : candidates;
    return matches.length === 1 ? matches[0] : undefined;
  }
  async function restore(track: PlaylistTrack, old: Existing, i: number) {
    if (
      !playlistId ||
      old.libraryTrackId ||
      !old.trackMbid ||
      !track.albumName ||
      !canDetach(old, playlistId, current, tracks)
    )
      return false;
    const pin = await recover(track, old, files, owner);
    if (!pin) return false;
    Object.assign(track, pin);
    repairs.set(i, old);
    return true;
  }
  function retainedFile(track: PlaylistTrack, old: Existing) {
    const path = pickPinnedLibraryPath(paths, old);
    const file = path && byPath.get(path);
    if (
      !file ||
      file.tid !== old.libraryTrackId ||
      (old.libraryAlbumId && old.libraryAlbumId !== file.aid)
    )
      return;
    const choice = reviewed(track);
    if (choice?.tid === file.tid && choice.aid === file.aid && choice !== file)
      throw new Error("A different file would be exported for a reviewed YouTube track.");
    return { file, selected: choice === file };
  }
  function canKeepRecording(track: PlaylistTrack, old: Existing, file: LocalFile) {
    const recording = { trackMbid: file.mbid };
    return (
      !recordingsConflict(track, recording) &&
      (!recordingsConflict(old, recording) || corroborates(track, old, file))
    );
  }
  async function retain(track: PlaylistTrack, old: Existing, i: number) {
    const match = retainedFile(track, old);
    if (!match) return false;
    const { file, selected } = match;
    if (
      !selected &&
      (!reviewedDuration(Number(track.durationMs), file.ms) ||
        !compatibleCredit(track, file.artist))
    )
      return false;
    if (!canKeepRecording(track, old, file)) return false;
    if (!(await usable(file, owner))) return false;
    track.libraryTrackId = file.tid;
    track.libraryAlbumId = selected ? (file.aid ?? undefined) : old.libraryAlbumId;
    if (selected) selections.set(i, { file });
    return true;
  }
  for (const [i, track] of ordered) {
    if (track.libraryTrackId || track.canonicalJobId || !track.durationMs) continue;
    const group = previousGroup(track);
    if (!group) continue;
    const old = previousTrack(track, group);
    if (!old) continue;
    const link = old.canonicalJobId ? restore : retain;
    if (!(await link(track, old, i))) continue;
    reserved.add(i);
    group.splice(group.indexOf(old), 1);
  }
  function verifySelections(next: PlaylistTrack[]) {
    for (const [i, { file, jobId }] of selections) {
      if (
        !next[i] ||
        next[i].canonicalJobId ||
        next[i].libraryTrackId !== file.tid ||
        next[i].libraryAlbumId !== file.aid ||
        !isPinned(file) ||
        (jobId && downloadTracker.getJob(jobId)?.status !== "failed")
      )
        throw new Error("Reviewed YouTube match changed during sync.");
    }
  }
  // Native lookup can yield while checking other files. Confirm both the
  // replacement and any blocked sibling again before normal job cleanup.
  function verifyRepairs(next: PlaylistTrack[]) {
    verifySelections(next);
    for (const [i, old] of repairs) {
      if (
        !next[i] ||
        next[i].canonicalJobId ||
        next[i].libraryTrackId !== tracks[i]?.libraryTrackId ||
        next[i].libraryAlbumId !== tracks[i]?.libraryAlbumId ||
        !canDetach(old, playlistId, current, next, true)
      )
        throw new Error("Playlist repair changed during sync. Check the queue before retrying.");
    }
  }
  return { reserved, files, reviewed, selections, verifyRepairs };
}

function localFiles() {
  return db
    .prepare<[], LocalFile>(`
    SELECT f.track_id tid, f.album_id aid, f.source, f.path, f.duration_ms ms,
           coalesce(nullif(f.artist_tag,''), t.artist_name) artist, t.title, t.mbid,
           t.artist_mbid artistMbid, a.release_group_mbid albumMbid, a.title album,
           count(*) OVER (PARTITION BY f.track_id) n
    FROM library_media_files f JOIN library_tracks t ON f.track_id=t.id
    LEFT JOIN library_albums a ON a.id=f.album_id
    WHERE f.available=1 AND f.source!='flow'
  `)
    .all();
}

export async function pinLocal(
  tracks: PlaylistTrack[],
  owner: unknown,
  assigned = new Map<number, Existing>(),
  current: Existing[] = [],
  local?: Awaited<ReturnType<typeof preserveLocal>>,
) {
  if (!tracks.some((t) => t.youtubeCredit)) return;
  // Only new inferences require a unique file. Existing pins select a track and album.
  const files = local ? local.files : localFiles();
  const reviewed = local ? local.reviewed : await reviews(files, owner);
  const choose = matcher(files, reviewed);
  const existing = new Map(
    current
      .filter((t) => t.libraryTrackId)
      .map((t) => [buildCoreTrackIdentity(t), t.libraryTrackId]),
  );
  function inferredFile(track: PlaylistTrack, file: LocalFile) {
    // Never let an MBID bypass version checks on an inferred credit.
    const copies = findLibraryCopies({
      ...track,
      artistName: file.artist,
      trackName: file.title,
      trackMbid: null,
    });
    return (
      copies.length === 1 && copies[0]?.trackId === file.tid && copies[0].file.path === file.path
    );
  }
  const jobFor = (track?: Existing) => track && downloadTracker.getJob(track.canonicalJobId);
  async function select(track: PlaylistTrack, previous?: Existing) {
    const file = choose(track, previous, jobFor(previous));
    if (!file) return;
    const linked = existing.get(buildCoreTrackIdentity(track));
    if (linked && linked !== file.tid) return;
    const selected = reviewed(track) === file;
    if (selected ? !isPinned(file) : !inferredFile(track, file)) return;
    if (!(await usable(file, owner))) return;
    // Detach only this occurrence. The failed job can serve other playlists.
    if (previous && jobFor(previous)?.status !== "failed") return;
    return { file, selected };
  }
  for (const [i, track] of tracks.entries()) {
    const previous = assigned.get(i);
    const result = await select(track, previous);
    if (!result) continue;
    const { file, selected } = result;
    if (selected) local?.selections.set(i, { file, jobId: previous?.canonicalJobId });
    assigned.delete(i);
    track.libraryTrackId = file.tid;
    track.libraryAlbumId = file.aid ?? undefined;
  }
}
