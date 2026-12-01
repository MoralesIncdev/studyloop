// Phase 10 "Transcript source chain" (design/EXECUTION-PLAN-post-review-v1.md).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ResolvedRoots } from "../src/config.js";
import { __setInnertubeClientForTests, type InnertubeClient, type RawTranscriptInfo } from "../src/lib/innertube.js";
import type { Project } from "../src/lib/models.js";
import {
  __resetYoutubeNegativeCacheForTests,
  resolveEffectiveTranscript,
  transcriptSourceForDeclaredPath,
} from "../src/lib/transcriptChain.js";
import { pathExists, writeJsonAtomic, writeProject } from "../src/lib/store.js";
import { writeTerms } from "../src/lib/terms.js";
import { asrCachePath, writeAsrCache } from "../src/lib/asr.js";
import { __setResolveYoutubeForTests } from "../src/lib/ytdlp.js";

const noRoots: ResolvedRoots = { libraryRoots: [], transcriptRoots: [], conceptDocs: [] };

function baseProject(overrides: Partial<Project> & Pick<Project, "id" | "source" | "transcript">): Project {
  const now = new Date().toISOString();
  return {
    title: "Test project",
    createdAt: now,
    updatedAt: now,
    lastPosition: 0,
    watchedUpTo: 0,
    ...overrides,
  };
}

/** A fake Innertube client whose getTranscript() resolves to `segments` (or throws, for the no-captions case). */
function fakeClient(opts: {
  segments?: { start: number; end: number; text: string }[];
  onGetInfo?: () => void;
  throwOnTranscript?: boolean;
}): InnertubeClient {
  return {
    async getInfo() {
      opts.onGetInfo?.();
      return {
        basic_info: { title: "A video", author: "Someone", duration: 120 },
        watch_next_feed: [],
        async getTranscript(): Promise<RawTranscriptInfo> {
          if (opts.throwOnTranscript) throw new Error("no transcript track");
          const nodes = (opts.segments ?? []).map((s) => ({
            type: "TranscriptSegment",
            start_ms: String(Math.round(s.start * 1000)),
            end_ms: String(Math.round(s.end * 1000)),
            snippet: { text: s.text },
          }));
          return { transcript: { content: { body: { initial_segments: nodes } } } };
        },
      };
    },
    async search() {
      return { results: [] };
    },
  };
}

describe("resolveEffectiveTranscript (Phase 10 chain)", () => {
  let dataDir: string;
  let libDir: string;
  const fallback = vi.fn(async (_url: string) => ({ videoId: "aBcDeFgHiJk", title: null, captions: null as { start: number; end: number; text: string }[] | null }));

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "studyloop-chain-data-"));
    libDir = await fs.mkdtemp(path.join(os.tmpdir(), "studyloop-chain-lib-"));
    __resetYoutubeNegativeCacheForTests();
    __setInnertubeClientForTests(null);
    fallback.mockReset();
    fallback.mockResolvedValue({ videoId: "aBcDeFgHiJk", title: null, captions: null });
    __setResolveYoutubeForTests(fallback);
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(libDir, { recursive: true, force: true });
    __setInnertubeClientForTests(null);
    __setResolveYoutubeForTests(null);
  });

  it("step 1 (pipeline) wins even when a sidecar and a derivable YouTube id are also present", async () => {
    const videoPath = path.join(libDir, "20200101 - Lesson [Vn8Y8AnxH14].mp4");
    await fs.writeFile(videoPath, "fake video bytes");
    // Decoy sidecar — must never be read since the pipeline transcript wins.
    await fs.writeFile(path.join(libDir, "20200101 - Lesson [Vn8Y8AnxH14].en.srt"), "1\n00:00:00,000 --> 00:00:01,000\nsidecar text\n");

    const project = baseProject({
      id: "proj-pipeline",
      source: { type: "local", path: videoPath },
      transcript: { type: "file", path: "pipeline.json" },
    });
    await writeProject(dataDir, project);
    await writeJsonAtomic(path.join(dataDir, "projects", project.id, "pipeline.json"), {
      segments: [{ start: 0, end: 1, text: "pipeline text" }],
    });

    // Fake client that would blow up if the chain ever fell through to youtube.
    __setInnertubeClientForTests(fakeClient({ onGetInfo: () => { throw new Error("must not call innertube"); } }));

    const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(result.source).toBe("pipeline");
    expect(result.transcribable).toBe(false);
    expect(result.segments).toEqual([{ start: 0, end: 1, text: "pipeline text" }]);
  });

  it("step 2 (sidecar) resolves when there's no pipeline transcript, and applies Phase 2 terms correction", async () => {
    const videoPath = path.join(libDir, "lesson.mp4");
    await fs.writeFile(videoPath, "fake video bytes");
    await fs.writeFile(
      path.join(libDir, "lesson.en.srt"),
      "1\n00:00:00,000 --> 00:00:01,000\ngive metro pro law now\n"
    );

    const project = baseProject({
      id: "proj-sidecar",
      source: { type: "local", path: videoPath },
      transcript: { type: "none" },
    });
    await writeProject(dataDir, project);
    await writeTerms(dataDir, project.id, {
      "metro pro law": { correct: "metoprolol", source: "user", createdAt: new Date().toISOString() },
    });

    const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(result.source).toBe("sidecar");
    expect(result.transcribable).toBe(false);
    expect(result.segments).toEqual([{ start: 0, end: 1, text: "give metoprolol now" }]);
  });

  it("step 3 (lazy youtube pull) resolves when there's no pipeline transcript and no sidecar, for a local video with a derivable id", async () => {
    const videoPath = path.join(libDir, "20200101 - Lesson [aBcDeFgHiJk].mp4");
    await fs.writeFile(videoPath, "fake video bytes");

    const project = baseProject({
      id: "proj-youtube-local",
      source: { type: "local", path: videoPath },
      transcript: { type: "none" },
    });
    await writeProject(dataDir, project);

    let calls = 0;
    __setInnertubeClientForTests(
      fakeClient({ segments: [{ start: 0, end: 2, text: "hello from youtube" }], onGetInfo: () => calls++ })
    );

    const first = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(first.source).toBe("youtube");
    expect(first.transcribable).toBe(false);
    expect(first.segments).toEqual([{ start: 0, end: 2, text: "hello from youtube" }]);
    expect(calls).toBe(1);
    expect(fallback).not.toHaveBeenCalled();

    const cachePath = path.join(dataDir, "transcripts", "aBcDeFgHiJk.json");
    expect(await pathExists(cachePath)).toBe(true);

    // Swap in a client that throws if ever invoked again — proves the second
    // resolve is served from the on-disk cache, not a second network call.
    __setInnertubeClientForTests(
      fakeClient({
        onGetInfo: () => {
          throw new Error("should not be called again — must be served from disk cache");
        },
      })
    );
    const second = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(second.source).toBe("youtube");
    expect(second.segments).toEqual([{ start: 0, end: 2, text: "hello from youtube" }]);
  });

  it("pulls youtube captions for a true youtube-source project (videoId known directly, not derived from a filename)", async () => {
    const project = baseProject({
      id: "proj-youtube-source",
      source: { type: "youtube", videoId: "zzzzzzzzzzz", url: "https://youtu.be/zzzzzzzzzzz" },
      transcript: { type: "none" },
    });
    await writeProject(dataDir, project);
    __setInnertubeClientForTests(fakeClient({ segments: [{ start: 0, end: 1, text: "hi" }] }));

    const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(result.source).toBe("youtube");
    expect(result.segments).toEqual([{ start: 0, end: 1, text: "hi" }]);
  });

  it("caches a captionless result from both providers for the session only", async () => {
    const videoPath = path.join(libDir, "20200101 - Lesson [nCaptionsHr].mp4");
    await fs.writeFile(videoPath, "fake video bytes");
    const project = baseProject({
      id: "proj-youtube-negative",
      source: { type: "local", path: videoPath },
      transcript: { type: "none" },
    });
    await writeProject(dataDir, project);

    let calls = 0;
    __setInnertubeClientForTests(fakeClient({ throwOnTranscript: true, onGetInfo: () => calls++ }));

    const first = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(first.source).toBeNull();
    expect(first.transcribable).toBe(true);
    expect(first.segments).toEqual([]);
    expect(calls).toBe(1);

    const second = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(second.transcribable).toBe(true);
    // Not re-attempted — negative cache is in-memory for the session.
    expect(calls).toBe(1);
    expect(await pathExists(path.join(dataDir, "transcripts", "nCaptionsHr.json"))).toBe(false);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("recovers metadata-only Innertube results with yt-dlp, then reuses the disk cache", async () => {
    const project = baseProject({
      id: "fallback-recovery",
      source: { type: "youtube", videoId: "aBcDeFgHiJk", url: "https://youtu.be/aBcDeFgHiJk" },
      transcript: { type: "none" },
    });
    await writeProject(dataDir, project);
    await writeTerms(dataDir, project.id, {
      "metro pro law": { correct: "metoprolol", source: "user", createdAt: new Date().toISOString() },
    });
    __setInnertubeClientForTests(fakeClient({ throwOnTranscript: true }));
    fallback.mockResolvedValue({ videoId: "aBcDeFgHiJk", title: null, captions: [
      { start: 0, end: 2, text: "give metro pro law now" },
      { start: 2, end: 2.01, text: "now" },
    ] });

    const first = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(first).toEqual({ source: "youtube", transcribable: false, segments: [
      { start: 0, end: 2, text: "give metoprolol now" },
    ] });
    expect(fallback).toHaveBeenCalledWith("https://www.youtube.com/watch?v=aBcDeFgHiJk");
    __resetYoutubeNegativeCacheForTests();
    __setInnertubeClientForTests(fakeClient({ onGetInfo: () => { throw new Error("must use cache"); } }));
    expect(await resolveEffectiveTranscript(dataDir, noRoots, project)).toEqual(first);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("shares a pending fallback between concurrent transcript readers", async () => {
    const project = baseProject({
      id: "fallback-concurrent",
      source: { type: "youtube", videoId: "aBcDeFgHiJk", url: "https://youtu.be/aBcDeFgHiJk" },
      transcript: { type: "none" },
    });
    await writeProject(dataDir, project);
    __setInnertubeClientForTests(fakeClient({ segments: [] }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fallback.mockImplementation(async () => {
      await gate;
      return { videoId: "aBcDeFgHiJk", title: null, captions: [{ start: 0, end: 2, text: "recovered" }] };
    });
    const reads = Promise.all(Array.from({ length: 3 }, () => resolveEffectiveTranscript(dataDir, noRoots, project)));
    try {
      await vi.waitFor(() => expect(fallback).toHaveBeenCalledTimes(1));
    } finally {
      release();
    }
    const results = await reads;
    for (const result of results) expect(result.segments).toEqual([{ start: 0, end: 2, text: "recovered" }]);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("allows retry after a fallback error and still reaches existing ASR data", async () => {
    const videoPath = path.join(libDir, "Lesson [aBcDeFgHiJk].mp4");
    await fs.writeFile(videoPath, "fake video bytes");
    const project = baseProject({ id: "fallback-retry", source: { type: "local", path: videoPath }, transcript: { type: "none" } });
    await writeProject(dataDir, project);
    await writeAsrCache(dataDir, videoPath, [{ start: 0, end: 1, text: "local transcript" }], "command");
    __setInnertubeClientForTests(fakeClient({ throwOnTranscript: true }));
    fallback.mockRejectedValueOnce(new Error("yt-dlp timed out"));
    fallback.mockResolvedValueOnce({ videoId: "aBcDeFgHiJk", title: null, captions: [{ start: 0, end: 1, text: "youtube transcript" }] });

    expect((await resolveEffectiveTranscript(dataDir, noRoots, project)).source).toBe("asr");
    expect(await pathExists(path.join(dataDir, "transcripts", "aBcDeFgHiJk.json"))).toBe(false);
    expect((await resolveEffectiveTranscript(dataDir, noRoots, project)).segments).toEqual([{ start: 0, end: 1, text: "youtube transcript" }]);
    expect(fallback).toHaveBeenCalledTimes(2);
  });

  it("keeps negative results scoped to the data directory and treats an empty disk cache as a miss", async () => {
    const project = baseProject({
      id: "fallback-cache-scope",
      source: { type: "youtube", videoId: "aBcDeFgHiJk", url: "https://youtu.be/aBcDeFgHiJk" },
      transcript: { type: "none" },
    });
    await writeProject(dataDir, project);
    await writeProject(libDir, project);
    __setInnertubeClientForTests(fakeClient({ segments: [] }));
    expect((await resolveEffectiveTranscript(dataDir, noRoots, project)).source).toBeNull();
    await writeJsonAtomic(path.join(libDir, "transcripts", "aBcDeFgHiJk.json"), { segments: [] });
    fallback.mockResolvedValue({ videoId: "aBcDeFgHiJk", title: null, captions: [{ start: 0, end: 1, text: "available now" }] });
    expect((await resolveEffectiveTranscript(libDir, noRoots, project)).source).toBe("youtube");
    expect(fallback).toHaveBeenCalledTimes(2);
  });

  it("step 4 (Phase 11 ASR cache) resolves when nothing else in the chain matched, and applies Phase 2 terms correction", async () => {
    const videoPath = path.join(libDir, "OpenGuardSeatedVolume2.mp4");
    await fs.writeFile(videoPath, "fake video bytes");
    const project = baseProject({
      id: "proj-asr",
      source: { type: "local", path: videoPath },
      transcript: { type: "none" },
    });
    await writeProject(dataDir, project);
    await writeTerms(dataDir, project.id, {
      "metro pro law": { correct: "metoprolol", source: "user", createdAt: new Date().toISOString() },
    });
    await writeAsrCache(dataDir, videoPath, [{ start: 0, end: 1, text: "give metro pro law now" }], "command");

    const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(result.source).toBe("asr");
    expect(result.transcribable).toBe(false);
    expect(result.segments).toEqual([{ start: 0, end: 1, text: "give metoprolol now" }]);
  });

  it("step 4 (ASR cache) is skipped for a project with no local video path (nothing to key the cache by)", async () => {
    const project = baseProject({
      id: "proj-asr-youtube-source",
      source: { type: "youtube", videoId: "noCaptionsHere", url: "https://youtu.be/noCaptionsHere" },
      transcript: { type: "none" },
    });
    await writeProject(dataDir, project);
    __setInnertubeClientForTests(fakeClient({ throwOnTranscript: true }));

    const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(result.transcribable).toBe(true);
    expect(result.source).toBeNull();
  });

  it("step 4 lives in the exact same <dataDir>/transcripts/ directory the youtube cache (step 3) uses", async () => {
    const videoPath = path.join(libDir, "another-lesson.mp4");
    await fs.writeFile(videoPath, "fake video bytes");
    await writeAsrCache(dataDir, videoPath, [{ start: 0, end: 1, text: "x" }], "endpoint");
    const cachePath = asrCachePath(dataDir, videoPath);
    expect(path.dirname(cachePath)).toBe(path.join(dataDir, "transcripts"));
    expect(await pathExists(cachePath)).toBe(true);
  });

  // Phase 04.1 Plan 2 (D-01 item 1, F-09, Open Question 3): dedupeRollingCaptions
  // is applied uniformly on all four chain branches, immediately before terms
  // correction — see transcriptChain.ts's step-1 comment for the full
  // determination and reasoning. One dedup case and one clean-input
  // (unchanged) case per branch, below.
  describe("dedupeRollingCaptions applied uniformly on every chain branch", () => {
    const rolling = [
      { start: 0, end: 2, text: "hello world" },
      { start: 2, end: 2.01, text: "world" }, // pure "reset" cue, fully contained in the tail
    ];
    const dedupedRolling = [{ start: 0, end: 2, text: "hello world" }];
    const clean = [
      { start: 0, end: 2, text: "hello world" },
      { start: 5, end: 7, text: "totally unrelated content" }, // real time gap, no shared boundary words
    ];

    it("step 1 (pipeline/declared captions.json) — an already-written rolling captions.json comes back deduped", async () => {
      const project = baseProject({
        id: "proj-pipeline-rolling",
        source: { type: "local", path: path.join(libDir, "rolling.mp4") },
        transcript: { type: "file", path: "captions.json" },
      });
      await fs.writeFile(path.join(libDir, "rolling.mp4"), "fake video bytes");
      await writeProject(dataDir, project);
      // This is the exact scenario the plan's Task 2 wiring exists for: a
      // pre-Phase-04.1 captions.json written by the ytdlp fallback at
      // project-creation time, never re-parsed as VTT text again (JSON files
      // route to transcripts.ts's JSON parser, not captionParse.ts's
      // cue-block parser Task 1's parse-time dedup lives in).
      await writeJsonAtomic(path.join(dataDir, "projects", project.id, "captions.json"), { segments: rolling });

      const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
      expect(result.source).toBe("youtube"); // captions.json's declared-path provenance
      expect(result.segments).toEqual(dedupedRolling);
    });

    it("step 1 (pipeline) — clean, non-rolling segments come back unchanged", async () => {
      const project = baseProject({
        id: "proj-pipeline-clean",
        source: { type: "local", path: path.join(libDir, "clean.mp4") },
        transcript: { type: "file", path: "captions.json" },
      });
      await fs.writeFile(path.join(libDir, "clean.mp4"), "fake video bytes");
      await writeProject(dataDir, project);
      await writeJsonAtomic(path.join(dataDir, "projects", project.id, "captions.json"), { segments: clean });

      const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
      expect(result.segments).toEqual(clean);
    });

    it("step 2 (sidecar) — rolling sidecar text comes back deduped", async () => {
      const videoPath = path.join(libDir, "rolling-sidecar.mp4");
      await fs.writeFile(videoPath, "fake video bytes");
      await fs.writeFile(
        path.join(libDir, "rolling-sidecar.en.srt"),
        ["1", "00:00:00,000 --> 00:00:02,000", "hello world", "", "2", "00:00:02,000 --> 00:00:02,010", "world"].join("\n")
      );
      const project = baseProject({
        id: "proj-sidecar-rolling",
        source: { type: "local", path: videoPath },
        transcript: { type: "none" },
      });
      await writeProject(dataDir, project);

      const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
      expect(result.source).toBe("sidecar");
      expect(result.segments).toEqual(dedupedRolling);
    });

    it("step 2 (sidecar) — clean, non-rolling segments come back unchanged", async () => {
      const videoPath = path.join(libDir, "clean-sidecar.mp4");
      await fs.writeFile(videoPath, "fake video bytes");
      await fs.writeFile(
        path.join(libDir, "clean-sidecar.en.srt"),
        ["1", "00:00:00,000 --> 00:00:02,000", "hello world", "", "2", "00:00:05,000 --> 00:00:07,000", "totally unrelated content"].join(
          "\n"
        )
      );
      const project = baseProject({
        id: "proj-sidecar-clean",
        source: { type: "local", path: videoPath },
        transcript: { type: "none" },
      });
      await writeProject(dataDir, project);

      const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
      expect(result.segments).toEqual(clean);
    });

    it("step 3 (lazy youtube/Innertube pull) — rolling Innertube segments come back deduped", async () => {
      const project = baseProject({
        id: "proj-youtube-rolling",
        source: { type: "youtube", videoId: "rollingVideoId", url: "https://youtu.be/rollingVideoId" },
        transcript: { type: "none" },
      });
      await writeProject(dataDir, project);
      // normalizeCaptions builds segments straight from Innertube's own
      // initial_segments node tree — never cue-block-parsed VTT text — so
      // this is the read-time dedup's first (and only) chance to fire.
      __setInnertubeClientForTests(fakeClient({ segments: rolling }));

      const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
      expect(result.source).toBe("youtube");
      expect(result.segments).toEqual(dedupedRolling);
    });

    it("step 3 (Innertube pull) — clean, non-rolling segments come back unchanged", async () => {
      const project = baseProject({
        id: "proj-youtube-clean",
        source: { type: "youtube", videoId: "cleanVideoId", url: "https://youtu.be/cleanVideoId" },
        transcript: { type: "none" },
      });
      await writeProject(dataDir, project);
      __setInnertubeClientForTests(fakeClient({ segments: clean }));

      const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
      expect(result.segments).toEqual(clean);
    });

    it("step 4 (ASR cache) — rolling cached ASR segments come back deduped", async () => {
      const videoPath = path.join(libDir, "rolling-asr.mp4");
      await fs.writeFile(videoPath, "fake video bytes");
      const project = baseProject({
        id: "proj-asr-rolling",
        source: { type: "local", path: videoPath },
        transcript: { type: "none" },
      });
      await writeProject(dataDir, project);
      await writeAsrCache(dataDir, videoPath, rolling, "command");

      const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
      expect(result.source).toBe("asr");
      expect(result.segments).toEqual(dedupedRolling);
    });

    it("step 4 (ASR cache) — clean, non-rolling segments come back unchanged", async () => {
      const videoPath = path.join(libDir, "clean-asr.mp4");
      await fs.writeFile(videoPath, "fake video bytes");
      const project = baseProject({
        id: "proj-asr-clean",
        source: { type: "local", path: videoPath },
        transcript: { type: "none" },
      });
      await writeProject(dataDir, project);
      await writeAsrCache(dataDir, videoPath, clean, "command");

      const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
      expect(result.segments).toEqual(clean);
    });
  });

  it("marks transcribable when no pipeline transcript, no sidecar, and no derivable youtube id exist", async () => {
    const videoPath = path.join(libDir, "OpenGuardSeatedVolume1.mp4");
    await fs.writeFile(videoPath, "fake video bytes");
    const project = baseProject({
      id: "proj-no-source",
      source: { type: "local", path: videoPath },
      transcript: { type: "none" },
    });
    await writeProject(dataDir, project);

    const result = await resolveEffectiveTranscript(dataDir, noRoots, project);
    expect(result).toEqual({ segments: [], source: null, transcribable: true });
  });
});

describe("transcriptSourceForDeclaredPath", () => {
  it("recognizes captions.json (pre-resolved youtube captions) as youtube provenance", () => {
    expect(transcriptSourceForDeclaredPath("captions.json")).toBe("youtube");
  });

  it("recognizes .srt/.vtt extensions as sidecar provenance", () => {
    expect(transcriptSourceForDeclaredPath("/lib/lesson.srt")).toBe("sidecar");
    expect(transcriptSourceForDeclaredPath("/lib/lesson.vtt")).toBe("sidecar");
  });

  it("defaults everything else (pipeline .json transcripts) to pipeline provenance", () => {
    expect(transcriptSourceForDeclaredPath("/transcripts/lesson.json")).toBe("pipeline");
  });
});
