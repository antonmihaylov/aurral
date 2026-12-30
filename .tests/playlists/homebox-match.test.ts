import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  corroborates,
  matcher,
  reviewedMatcher,
} from "../../backend/services/playlists/homeboxMatch.ts";

const file = {
  tid: 1,
  aid: 1,
  source: "readonly",
  path: "/music/home.flac",
  mbid: null,
  artistMbid: null,
  album: null,
  albumMbid: null,
  artist: "Nora Vale",
  title: "Home",
  ms: 200000,
  n: 1,
};
const video = {
  artistName: "Channel",
  trackName: "Nora Vale - Home",
  youtubeCredit: [],
  durationMs: 201000,
};
const choose = matcher([file]);

test("Only an existing link can rely on a matching album name and rounding tolerance", () => {
  const song = { artistName: file.artist, trackName: file.title, durationMs: 201300 };
  const cached = { artistMbid: "artist", albumName: "Studio", albumMbid: "other" };
  const local = { ...file, artistMbid: "artist", album: "studio", albumMbid: "group" };
  assert.equal(corroborates(song, cached, local), true);
  assert.equal(corroborates(song, cached, local, true), false);
  for (const change of [
    { album: "Concert" },
    { ms: 199799 },
    { title: "Home (Live)" },
    { artistMbid: "other" },
    { artist: "Guest" },
  ]) {
    assert.equal(corroborates(song, cached, { ...local, ...change }), false);
  }
});

test("The title must specify a complete credit and version", () => {
  assert.equal(choose({ ...video, trackName: "Nora Vale — Home (Official Video)" }), file);
  for (const name of [
    "Home",
    "Nora Vale - Home (Live)",
    "Nora Vale - Home - Remix",
    "Nora Vale - Home [Radio Edit]",
    "Other - Home",
  ]) {
    assert.equal(choose({ ...video, trackName: name }), undefined);
  }
  assert.equal(choose({ ...video, youtubeCredit: ["Channel"] }), undefined);
  assert.equal(choose({ ...video, durationMs: null }), undefined);
  assert.equal(choose({ ...video, durationMs: 201001 }), undefined);
});

test("Known Bulgarian credits retain the complete ordered collaboration", () => {
  const local = { ...file, artist: "Jluch, Grigovor, Gena" };
  const match = matcher([local]);
  assert.equal(match({ ...video, trackName: "ЖЛЪЧ / ГРИГОВОР / ГЕНА - Home (ВИДЕО)" }), local);
  assert.equal(match({ ...video, trackName: "ГРИГОВОР / ЖЛЪЧ / ГЕНА - Home" }), undefined);
});

test("Only a unique compatible file can displace a failed reference", () => {
  assert.equal(choose(video, {}, { status: "failed" }), file);
  for (const status of ["done", "pending", "downloading", "blocked", "saved", "cancelled"]) {
    assert.equal(choose(video, {}, { status }), undefined);
  }
  assert.equal(choose(video, { libraryTrackId: 5 }, { status: "failed" }), undefined);
  assert.equal(
    choose(video, { trackMbid: "one" }, { status: "failed", trackMbid: "two" }),
    undefined,
  );
  assert.equal(matcher([{ ...file, mbid: "one" }])({ ...video, trackMbid: "two" }), undefined);
  assert.equal(matcher([file, file])(video), undefined);
  assert.equal(matcher([{ ...file, n: 2 }])(video), undefined);
});

test("A primary artist copy retains native precedence", () => {
  const song = {
    ...video,
    artistName: file.artist,
    trackName: file.title,
    youtubeCredit: [file.artist, "Milo Shore"],
  };
  const collaboration = { ...file, artist: "Nora Vale & Milo Shore" };
  assert.equal(matcher([collaboration])(song), collaboration);
  assert.equal(matcher([file, collaboration])(song), undefined);
});

test("A Bulgarian title can use its Latin spelling only with a unique, complete credit", () => {
  const song = { ...video, trackName: "Жлъч ft. Гена - Черна нощ [ Official HD Video ]" };
  const latin = { ...file, artist: "Jluch, Gena", title: "Cherna nosht" };
  assert.equal(matcher([latin])(song), latin);
  for (const change of [
    { artist: "Gena" },
    { title: "Cherna nosht (live)" },
    { title: "Черна ношт" },
    { ms: 199999 },
  ]) {
    assert.equal(matcher([{ ...latin, ...change }])(song), undefined);
  }
  assert.equal(matcher([latin, latin])(song), undefined);
});

test("An exact reviewed recording is private, version specific and never replaces an active job", () => {
  const source = { ...video, sourceVideoId: "video1", albumName: null };
  const local = {
    ...file,
    n: 2,
    aid: 1,
    title: "Home (Original Mix)",
    ms: 197000,
    path: "/music/Home.mp3",
    mbid: "local",
  };
  const rule = { ...source, youtubeId: source.sourceVideoId, file: local, owner: 1 };
  const lookup = (f = local, owner = 1) => matcher([f], reviewedMatcher([f], [rule], owner));
  const failed = { status: "failed" };
  assert.equal(lookup()(source), local);
  assert.equal(lookup()(source, source, failed), local);
  assert.equal(lookup()(source, source, { ...failed, trackMbid: "other" }), undefined);
  assert.equal(lookup()(source, { ...source, durationMs: 100000 }, failed), undefined);
  for (const status of ["pending", "downloading", "cancelled", "blocked", "done"]) {
    assert.equal(lookup()(source, source, { status }), undefined);
  }
  for (const change of [
    { sourceVideoId: "other" },
    { trackName: "Other" },
    { artistName: "Other" },
    { albumName: "Remix" },
    { durationMs: 201001 },
    { youtubeCredit: ["Nora Vale"] },
    { trackMbid: "other" },
    { libraryTrackId: 5 },
  ]) {
    assert.equal(lookup()({ ...source, ...change }), undefined);
  }
  for (const change of [
    { path: "/music/moved" },
    { ms: 196999 },
    { artist: "Guest" },
    { title: "Home (Live)" },
    { mbid: "other" },
  ]) {
    assert.equal(lookup({ ...local, ...change })(source), undefined);
  }
  assert.equal(lookup(local, 2)(source), undefined);
  assert.throws(() => reviewedMatcher([local], [rule, rule], 1), /Duplicate/);
});

test("Only an explicitly approved alternative can exceed the four-second review limit", () => {
  const source = { ...video, sourceVideoId: "video1", albumName: null };
  const local = {
    ...file,
    aid: 1,
    title: "Home (Extended)",
    ms: 310000,
    path: "/music/Extended.flac",
    mbid: null,
  };
  const rule = { ...source, youtubeId: source.sourceVideoId, owner: 1, file: local };
  const approved = { ...rule, approvedAlternative: true };
  const lookup = (row: Record<string, unknown>, copy = local, owner = 1) =>
    matcher([copy], reviewedMatcher([copy], [row], owner));
  const failed = { status: "failed" };
  for (const flag of [undefined, false, "true", 1])
    assert.equal(lookup({ ...rule, approvedAlternative: flag })(source, source, failed), undefined);
  assert.equal(lookup(approved)(source, source, failed), local);
  assert.equal(lookup(approved, local, 2)(source), undefined);
  assert.equal(lookup(approved, { ...local, ms: 310001 })(source), undefined);
  assert.equal(lookup(approved)({ ...source, durationMs: 201001 }), undefined);
  assert.equal(lookup(approved)(source, source, { status: "pending" }), undefined);
  assert.equal(lookup(approved)(source, source, { ...failed, trackMbid: "other" }), undefined);
  assert.equal(lookup(approved)(source, { ...source, trackMbid: "other" }, failed), undefined);
});

test("performer correction keeps the original title available for transliteration", () => {
  const local = { ...file, artist: "Jluch", title: "Cherna nosht" };
  const corrected = {
    ...video,
    artistName: "Жлъч",
    trackName: "Черна нощ",
    youtubeOriginal: { artistName: "Channel", trackName: "Жлъч - Черна нощ" },
  };
  assert.equal(matcher([local])(corrected), local);
});
