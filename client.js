/**
 * ACE Music connector — browser half (v0.1.5).
 *
 * Shows songs as a live Chat node as soon as an ACE Music tool result carries
 * them. A small conversation definition folds the normalized songs from
 * `meta.aceMusic.songs` into one player per Turn. Rendering snapshots already
 * show the live stream; while a song is pending the card asks the Host's
 * authenticated refresh route for a fresh snapshot and swaps in the completed
 * recording automatically. Every audio URL is an ACE Music media link taken
 * from the MCP result `_meta`, not a user-supplied URL.
 */
window.__ModuleLoader__.load({
  id: "dsh-acemusic-cmcp",
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    const NODE_KIND = "ace-music-player";
    const PLAYER_TOOL_NAMES = new Set(["show_songs", "get_song", "create_song"]);
    const REFRESH_ROUTE = "/api/ace-music/songs";
    const ACE_MUSIC_STUDIO_URL = "https://acemusic.ai/create/";
    /** Official ACE Music mark, embedded so the card needs no network request. */
    const ACE_MUSIC_MARK =
      "data:image/png;base64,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";
    // The upstream get_song round trip is typically a few hundred ms. The old
    // 2.5 s first wait + 5 s idle gap after every response dominated completion
    // detection. Poll once early (the Host now remembers the create_song
    // snapshot), then keep a short gap: one pending card settles at roughly
    // 23-33 polls/min. Multiple cards/tabs are capped by the Host's shared
    // 36/min refresh budget (24/min stays free for real tool calls).
    const REFRESH_FIRST_MS = 400;
    const REFRESH_INTERVAL_MS = 1500;
    const REFRESH_ERROR_MIN_MS = 2500;
    const REFRESH_MAX_INTERVAL_MS = 20000;
    const REFRESH_MAX_AGE_MS = 15 * 60 * 1000;

    const CSS = `
.ace-m-player{border:1px solid var(--dsw-alias-border-l1,#30343d);border-radius:16px;background:var(--dsw-alias-bg-layer-1,#191b21);padding:14px 16px 12px;margin:2px 0;max-width:760px;overflow:hidden}
.ace-m-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px}
.ace-m-brand{display:flex;align-items:center;gap:10px;min-width:0}
.ace-m-mark{display:inline-block;flex:none;width:24px;height:24px;background-color:var(--dsw-alias-label-primary,#f3f4f6);-webkit-mask:url("${ACE_MUSIC_MARK}") center/contain no-repeat;mask:url("${ACE_MUSIC_MARK}") center/contain no-repeat}
.ace-m-brandtext{display:flex;flex-direction:column;min-width:0}
.ace-m-kicker{font-size:15px;letter-spacing:0;font-weight:700;color:var(--dsw-alias-label-primary,#f3f4f6);line-height:1.3}
.ace-m-actions{display:flex;align-items:center;gap:8px;flex:none;min-width:0}
.ace-m-open{flex:none;display:inline-flex;align-items:center;gap:4px;border:1px solid var(--dsw-alias-border-l1,#353a44);border-radius:999px;padding:4px 11px;font-size:12px;line-height:1.4;font-weight:500;color:var(--dsw-alias-label-secondary,#a4aab7);background:var(--dsw-alias-bg-layer-2,#24272e);text-decoration:none;white-space:nowrap;cursor:pointer}
.ace-m-open:hover{color:var(--dsw-alias-label-primary,#f3f4f6);background:var(--dsw-alias-bg-layer-3,#30343d);text-decoration:underline}
.ace-m-open:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#64a8ff);outline-offset:1px}
.ace-m-songs{display:flex;flex-direction:column;gap:10px}
.ace-m-song{display:flex;gap:12px;align-items:flex-start;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1,#2c3039)}
.ace-m-song:first-child{padding-top:2px;border-top:0}
.ace-m-art{flex:none;width:72px;height:72px;border-radius:12px;overflow:hidden;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,#23c7bd,#4492f5 55%,#ff9e58);color:#fff;font-size:26px;box-shadow:0 3px 12px rgba(0,0,0,.18)}
.ace-m-art img{width:100%;height:100%;object-fit:cover;display:block}
.ace-m-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:5px}
.ace-m-top{display:flex;align-items:center;flex-wrap:wrap;gap:7px;min-width:0}
.ace-m-title{font-size:15px;font-weight:650;color:var(--dsw-alias-label-primary,#f3f4f6);line-height:1.35;overflow-wrap:anywhere}
.ace-m-chip{border-radius:999px;padding:1px 7px;font-size:11px;line-height:1.55;border:1px solid var(--dsw-alias-border-l1,#333844);color:var(--dsw-alias-label-secondary,#a1a6b3);white-space:nowrap}
.ace-m-chip-ready{color:var(--dsw-alias-state-success-primary,#6bd491);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#6bd491) 35%,transparent)}
.ace-m-chip-live{color:var(--dsw-alias-state-warn-primary,#f0b966);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f0b966) 35%,transparent)}
.ace-m-meta{font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary,#a1a6b3);display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px}
.ace-m-meta span+span::before{content:"·";margin-right:10px;opacity:.55}
.ace-m-audio{display:block;width:100%;height:38px;margin-top:1px;color-scheme:dark light}
.ace-m-pending{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#a1a6b3);border:1px dashed var(--dsw-alias-border-l2,#454b58);border-radius:9px;padding:6px 9px;margin-top:1px}
.ace-m-wait{display:flex;align-items:center;gap:8px;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-secondary,#a1a6b3);border:1px dashed var(--dsw-alias-border-l2,#454b58);border-radius:10px;padding:9px 11px;margin-top:2px}
.ace-m-links{display:flex;flex-wrap:wrap;gap:10px;min-height:0}
.ace-m-link{font-size:12px;line-height:1.5;color:var(--dsw-alias-brand-primary,#64a8ff);text-decoration:none;overflow-wrap:anywhere}
.ace-m-link:hover{text-decoration:underline}
.ace-m-retry{appearance:none;border:1px solid var(--dsw-alias-border-l2,#49505e);border-radius:8px;background:var(--dsw-alias-bg-layer-2,#24272e);color:var(--dsw-alias-label-primary,#f3f4f6);font:inherit;font-size:12px;line-height:1.5;padding:1px 8px;margin-left:4px;cursor:pointer}
.ace-m-retry:hover{background:var(--dsw-alias-bg-layer-3,#30343d)}
.ace-m-retry:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#64a8ff);outline-offset:1px}
.ace-m-error{color:var(--dsw-alias-state-error-primary,#ff8a80)}
.ace-m-spinner{flex:none;width:12px;height:12px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2,#4b5261);border-top-color:var(--dsw-alias-brand-primary,#64a8ff);display:inline-block;animation:ace-m-spin .9s linear infinite}
@keyframes ace-m-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.ace-m-spinner{animation:none}}
@media (max-width:540px){.ace-m-art{width:56px;height:56px}.ace-m-player{padding:12px}.ace-m-head{align-items:flex-start}}
`;

    function formatDuration(value) {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
      const total = Math.round(value);
      return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
    }

    function statusChip(song) {
      if (song.live) return { text: "实时生成流", className: "ace-m-chip ace-m-chip-live" };
      if (song.status === "ready") return { text: "已完成", className: "ace-m-chip ace-m-chip-ready" };
      if (song.status === "rendering") return { text: "生成中", className: "ace-m-chip ace-m-chip-live" };
      if (song.status === "failed") return { text: "生成失败", className: "ace-m-chip ace-m-error" };
      return { text: song.status || "", className: "ace-m-chip" };
    }

    function isPlayableSong(song) {
      return Boolean(song && song.status === "ready" && !song.live && typeof song.audioUrl === "string" && song.audioUrl !== "");
    }

    function hasAudioUrl(song) {
      return Boolean(song && typeof song.audioUrl === "string" && song.audioUrl !== "");
    }

    /**
     * Rendering snapshots carry a short-lived preview stream. Keep polling
     * until the completed (non-live) recording is available. A ready song that
     * arrived without media metadata also gets another refresh.
     */
    function needsSongRefresh(song) {
      if (!song || typeof song.id !== "string") return false;
      if (song.status === "failed") return false;
      if (song.status === "ready") return Boolean(song.live || !song.audioUrl);
      return true;
    }

    function mergeSongSnapshots(current, updates) {
      if (!Array.isArray(updates) || updates.length === 0) return current;
      const merged = new Map(current.map((song) => [song.id, song]));
      let changed = false;
      for (const update of updates) {
        if (!update || typeof update.id !== "string") continue;
        const previous = merged.get(update.id);
        if (!previous) {
          merged.set(update.id, update);
          changed = true;
          continue;
        }
        // Never let an older "rendering" snapshot replace a ready recording.
        if (isPlayableSong(previous) && !isPlayableSong(update)) continue;
        if ((previous.status === "ready" || previous.status === "failed") && update.status !== "ready" && update.status !== "failed")
          continue;
        const next = { ...previous, ...update };
        for (const field of ["audioUrl", "coverUrl", "songPage", "modelName", "durationSec"]) {
          if ((next[field] === null || next[field] === undefined || next[field] === "") && previous[field]) {
            next[field] = previous[field];
          }
        }
        // ACE can report `ready` slightly before it attaches the final audio
        // link. Keep an existing preview playable, but leave it marked live
        // (thus pending) until a real non-live recording URL arrives.
        if (update.status === "ready" && !update.live && !update.audioUrl && !isPlayableSong(previous) && hasAudioUrl(previous)) {
          next.live = true;
        }
        if (JSON.stringify(next) !== JSON.stringify(previous)) {
          merged.set(update.id, next);
          changed = true;
        }
      }
      return changed ? [...merged.values()] : current;
    }

    function SongRow({ song, index, onPlay, registerAudio }) {
      const [audioProblem, setAudioProblem] = React.useState(null);
      const [audioSlow, setAudioSlow] = React.useState(false);
      const audioRef = React.useRef(null);
      React.useEffect(() => {
        setAudioProblem(null);
        setAudioSlow(false);
        if (!song.audioUrl) return undefined;
        const timer = setTimeout(() => {
          const audio = audioRef.current;
          // A load error already has its own message. Do not also claim that
          // the same failed audio is still loading.
          if (audio && audio.readyState === 0 && !audio.error) {
            setAudioSlow(true);
          }
        }, 5000);
        return () => clearTimeout(timer);
      }, [song.audioUrl]);
      const chip = statusChip(song);
      const meta = [];
      meta.push(song.modelName || "ACE Music");
      if (song.durationSec) meta.push(formatDuration(song.durationSec));
      if (index === 0) meta.push("版本 A");
      else if (index === 1) meta.push("版本 B");
      else meta.push(`版本 ${index + 1}`);

      return h(
        "div",
        { className: "ace-m-song", "data-ace-m-song": song.id },
        h(
          "div",
          { className: "ace-m-art" },
          song.coverUrl
            ? h("img", {
                src: song.coverUrl,
                alt: `${song.title || "ACE Music"} 封面`,
                loading: "lazy",
                referrerPolicy: "no-referrer",
                onError: (event) => {
                  event.currentTarget.style.display = "none";
                },
              })
            : h("span", { "aria-hidden": true }, "♪"),
        ),
        h(
          "div",
          { className: "ace-m-info" },
          h(
            "div",
            { className: "ace-m-top" },
            h("span", { className: "ace-m-title" }, song.title || "未命名歌曲"),
            chip.text ? h("span", { className: chip.className }, chip.text) : null,
          ),
          h(
            "div",
            { className: "ace-m-meta" },
            meta.map((value, i) => h("span", { key: i }, value)),
          ),
          song.audioUrl
            ? h("audio", {
                className: "ace-m-audio",
                controls: true,
                preload: "auto",
                src: song.audioUrl,
                "aria-label": `播放 ${song.title} 版本 ${String.fromCharCode(65 + index)}`,
                ref: (node) => {
                  audioRef.current = node;
                  registerAudio(song.id, node);
                },
                onPlay: () => {
                  setAudioProblem(null);
                  setAudioSlow(false);
                  onPlay(song.id);
                },
                onLoadedMetadata: () => {
                  setAudioProblem(null);
                  setAudioSlow(false);
                },
                onCanPlay: () => setAudioSlow(false),
                onError: (event) => {
                  const code = event?.currentTarget?.error?.code || 0;
                  setAudioSlow(false);
                  setAudioProblem(code);
                },
              })
            : h(
                "div",
                { className: "ace-m-pending" },
                song.status === "ready"
                  ? "这首歌已生成，但 ACE Music 这次没有返回可播放的媒体流。可以点击右上角的「打开 ACE Music」查看。"
                  : "音频流还在准备中，稍等片刻再看这张卡片。",
              ),
          audioProblem !== null
            ? song.live
              ? h("div", { className: "ace-m-pending", role: "status" }, "实时音频还在准备，插件会自动刷新；完成后会切换为完整录音。")
              : h(
                  "div",
                  { className: "ace-m-pending ace-m-error", role: "alert" },
                  `音频暂时无法加载${audioProblem ? `（媒体错误 ${audioProblem}）` : ""}。可以直接打开音频链接重试。`,
                  h("a", { className: "ace-m-link", href: song.audioUrl, target: "_blank", rel: "noreferrer noopener" }, "打开音频"),
                )
            : null,
          audioSlow
            ? h(
                "div",
                { className: "ace-m-pending", role: "status" },
                "音频还在加载。如果长时间没有声音，可以直接打开音频链接试听。",
                h("a", { className: "ace-m-link", href: song.audioUrl, target: "_blank", rel: "noreferrer noopener" }, "打开音频"),
              )
            : null,
        ),
      );
    }

    function AceMusicPlayerCard({ songs: initialSongs }) {
      const audioRefs = React.useRef(new Map());
      const [songs, setSongs] = React.useState(initialSongs);
      const [refreshError, setRefreshError] = React.useState(null);
      const [refreshNonce, setRefreshNonce] = React.useState(0);

      const registerAudio = React.useCallback((id, node) => {
        if (node) audioRefs.current.set(id, node);
        else audioRefs.current.delete(id);
      }, []);
      const pauseOthers = React.useCallback((id) => {
        for (const [otherId, audio] of audioRefs.current) {
          if (otherId !== id) {
            try {
              audio.pause();
            } catch {}
          }
        }
      }, []);

      const incomingSignature = initialSongs
        .map((song) =>
          [
            song.id,
            song.title || "",
            song.status,
            song.live ? "1" : "0",
            song.audioUrl || "",
            song.coverUrl || "",
            song.durationSec || "",
            song.modelName || "",
            song.songPage || "",
          ].join(":"),
        )
        .join("|");
      React.useEffect(() => {
        setSongs((current) => mergeSongSnapshots(current, initialSongs));
      }, [incomingSignature]);

      const pendingIds = songs.filter(needsSongRefresh).map((song) => song.id);
      const pendingKey = pendingIds.join(",");
      React.useEffect(() => {
        setRefreshError(null);
        if (pendingKey === "") return undefined;
        let cancelled = false;
        let timer;
        let controller;
        let inFlight = false;
        let nextDelay = REFRESH_FIRST_MS;
        let firstRequest = true;
        let activeSince = document.visibilityState === "visible" ? Date.now() : null;
        let activeElapsed = 0;
        const elapsedVisible = () => activeElapsed + (activeSince === null ? 0 : Date.now() - activeSince);
        const schedule = (delay) => {
          clearTimeout(timer);
          timer = setTimeout(poll, delay);
        };

        const poll = async () => {
          if (cancelled || inFlight) return;
          if (document.visibilityState === "hidden") {
            if (activeSince !== null) {
              activeElapsed += Date.now() - activeSince;
              activeSince = null;
            }
            // Do not keep a timer or count hidden time against the deadline.
            // visibilitychange resumes polling immediately when the page returns.
            return;
          }
          if (activeSince === null) activeSince = Date.now();
          if (elapsedVisible() > REFRESH_MAX_AGE_MS) {
            setRefreshError("自动刷新等待超时，请打开 ACE Music 页面查看。");
            return;
          }
          inFlight = true;
          controller = new AbortController();
          try {
            const response = await fetch(REFRESH_ROUTE, {
              method: "POST",
              headers: { "content-type": "application/json" },
              // The first automatic poll may reuse the Host's short-lived
              // create_song snapshot. Every later poll and every manual
              // "refresh now" must bypass that cache, otherwise a stale
              // rendering snapshot could be served repeatedly.
              body: JSON.stringify({
                ids: pendingKey.split(","),
                fresh: refreshNonce > 0 || !firstRequest,
              }),
              cache: "no-store",
              signal: controller.signal,
            });
            const payload = await response.json().catch(() => null);
            if (cancelled) return;
            const rateLimited =
              response.status === 429 ||
              payload?.code === "rate-limited" ||
              payload?.rateLimited === true;
            if (rateLimited) {
              // The Host caps refresh polling across all cards/tabs. A cached
              // snapshot may ride along; without one, show why the card is
              // waiting and retry after the advertised delay.
              firstRequest = false;
              if (Array.isArray(payload?.songs) && payload.songs.length > 0) {
                setSongs((current) => mergeSongSnapshots(current, payload.songs));
                setRefreshError(null);
              } else {
                setRefreshError(
                  payload && typeof payload.message === "string" && payload.message.trim() !== ""
                    ? payload.message.slice(0, 180)
                    : "刷新请求过多，稍后自动重试。",
                );
              }
              const retryAfter = Number(payload?.retryAfterMs);
              nextDelay = Math.max(
                REFRESH_INTERVAL_MS,
                Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : REFRESH_INTERVAL_MS, REFRESH_MAX_INTERVAL_MS),
              );
            } else {
              if (!response.ok || !payload || payload.ok !== true) {
                throw new Error(payload && payload.message ? payload.message : `HTTP ${response.status}`);
              }
              firstRequest = false;
              setSongs((current) => mergeSongSnapshots(current, payload.songs || []));
              setRefreshError(null);
              nextDelay = REFRESH_INTERVAL_MS;
            }
          } catch (error) {
            if (cancelled || error?.name === "AbortError") return;
            const detail = error && error.message ? String(error.message) : "网络错误";
            setRefreshError(detail.slice(0, 180));
            nextDelay = Math.min(Math.max(nextDelay * 2, REFRESH_ERROR_MIN_MS), REFRESH_MAX_INTERVAL_MS);
          } finally {
            inFlight = false;
          }
          if (!cancelled && document.visibilityState === "visible") schedule(nextDelay);
        };

        // A hidden tab does no network I/O. Returning to the page checks
        // immediately instead of waiting for the next scheduled tick.
        const onVisibilityChange = () => {
          if (cancelled) return;
          if (document.visibilityState === "visible") {
            if (activeSince === null) activeSince = Date.now();
            if (!inFlight) schedule(250);
          } else if (activeSince !== null) {
            activeElapsed += Date.now() - activeSince;
            activeSince = null;
            clearTimeout(timer);
          }
        };
        document.addEventListener("visibilitychange", onVisibilityChange);
        // A manual refresh skips the automatic first-poll delay.
        timer = setTimeout(poll, refreshNonce > 0 ? 0 : REFRESH_FIRST_MS);
        return () => {
          cancelled = true;
          document.removeEventListener("visibilitychange", onVisibilityChange);
          clearTimeout(timer);
          try {
            controller?.abort();
          } catch {}
        };
      }, [pendingKey, refreshNonce]);

      const audioSongs = songs.filter(hasAudioUrl);
      const pendingSongs = songs.filter(needsSongRefresh);
      const waitingForAudio = pendingSongs.filter((song) => !hasAudioUrl(song));
      const failedSongs = songs.filter((song) => song && song.status === "failed");

      return h(
        "div",
        { className: "ace-m-player", "data-ace-music-player": "true" },
        h("style", {}, CSS),
        h(
          "div",
          { className: "ace-m-head" },
          h(
            "div",
            { className: "ace-m-brand" },
            h("span", { className: "ace-m-mark", "aria-hidden": true }),
            h(
              "div",
              { className: "ace-m-brandtext" },
              h("span", { className: "ace-m-kicker" }, "ACE Music"),
            ),
          ),
          h(
            "div",
            { className: "ace-m-actions" },
            h(
              "a",
              {
                className: "ace-m-open",
                href: ACE_MUSIC_STUDIO_URL,
                target: "_blank",
                rel: "noreferrer noopener",
                title: "打开 ACE Music 个人创作台",
              },
              "打开 ACE Music ↗",
            ),
          ),
        ),
        audioSongs.length > 0
          ? h(
              "div",
              { className: "ace-m-songs" },
              songs.map((song, index) =>
                hasAudioUrl(song)
                  ? h(SongRow, {
                      key: song.id,
                      song,
                      index,
                      onPlay: pauseOthers,
                      registerAudio,
                    })
                  : null,
              ),
            )
          : null,
        pendingSongs.length > 0
          ? h(
              "div",
              { className: "ace-m-wait", role: "status", "aria-live": "polite" },
              h("span", { className: "ace-m-spinner", "aria-hidden": true }),
              h(
                "span",
                {},
                audioSongs.length > 0
                  ? waitingForAudio.length > 0
                    ? `其余 ${waitingForAudio.length} 个版本的实时音频正在准备，完成后会自动切换为完整录音。`
                    : "歌曲仍在生成，完成后会自动更新为完整录音。"
                  : `${songs.length > 1 ? `${songs.length} 个版本` : "歌曲"}已开始生成，正在准备实时播放器…`,
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "ace-m-retry",
                  onClick: () => setRefreshNonce((value) => value + 1),
                },
                "立即刷新",
              ),
            )
          : null,
        failedSongs.length > 0
          ? h(
              "div",
              { className: "ace-m-pending ace-m-error", role: "alert" },
              `有 ${failedSongs.length} 个版本生成失败，请打开 ACE Music 查看或重新生成。`,
            )
          : null,
        refreshError !== null && pendingSongs.length > 0
          ? h(
              "div",
              { className: "ace-m-pending ace-m-error", role: "alert" },
              `自动刷新暂时失败（${refreshError}），稍后会自动重试。`,
              h(
                "button",
                {
                  type: "button",
                  className: "ace-m-retry",
                  onClick: () => setRefreshNonce((value) => value + 1),
                },
                "立即重试",
              ),
            )
          : null,
      );
    }

    function songsFromToolResult(event) {
      if (!event || event.type !== "tool/result") return null;
      const pack = event.data && event.data.meta && typeof event.data.meta === "object" ? event.data.meta.aceMusic : null;
      if (!pack || typeof pack !== "object" || !PLAYER_TOOL_NAMES.has(pack.tool) || !Array.isArray(pack.songs)) return null;
      return pack.songs.filter((song) => song && typeof song.id === "string");
    }

    /**
     * A final answer is a settled Assistant message with visible reply content
     * and no tool calls. This mirrors how the Chat transcript decides where
     * the process disclosure ends and the answer begins.
     */
    function isFinalAssistantMessage(event) {
      if (!event || event.type !== "assistant/message") return false;
      const blocks = event.data?.message?.content ?? event.data?.message?.blocks;
      if (!Array.isArray(blocks) || blocks.length === 0) return false;
      let visible = false;
      for (const block of blocks) {
        const type = block?.type ?? block?.kind;
        if (type === "tool-call") return false;
        if (type === "text" && typeof block.text === "string" && block.text.trim() !== "") visible = true;
        else if (type === "image" || type === "file") visible = true;
      }
      return visible;
    }

    /**
     * One live Chat node per Turn that used an ACE Music player tool. It is
     * keyed by the durable Turn number, so every later Turn gets its own node
     * and can summon a fresh player as soon as its first song result lands.
     * The node lives outside the folded process group and never waits for
     * turn/end (unlike a completed-Turn footer).
     *
     * The player first appears at the Turn's first song result. Once a final
     * answer settles, it moves just above that answer's Step — after the
     * process rows and before the reply — matching the Codex placement.
     *
     * Every matched event is reported as `start`: the Conversation engine
     * initializes the Context from the earliest loaded Match and routes all
     * later Matches through update(). History replay begins a Turn with a
     * step/start (and assistant messages) before the first song result exists,
     * so reporting those as `update` would fail with an update arriving before
     * its start Match and blank the Chat view.
     */
    const aceMusicPlayerDefinition = {
      kind: NODE_KIND,
      target: "chat",
      match(event) {
        if (!event) return null;
        if (event.type === "tool/result") {
          const songs = songsFromToolResult(event);
          if (!songs || songs.length === 0) return null;
          return { id: String(event.data.turn), role: "start" };
        }
        if ((event.type === "assistant/message" || event.type === "step/start") && typeof event.data?.turn === "number") {
          return { id: String(event.data.turn), role: "start" };
        }
        return null;
      },
      start(_context, match) {
        const event = match.event;
        const songs = songsFromToolResult(event) || [];
        return {
          turn: event.data.turn,
          songs,
          firstResultSeq: songs.length > 0 ? event.seq : null,
          latestStepStartSeq: event.type === "step/start" ? event.seq : null,
          answerAnchorSeq: null,
        };
      },
      update(context, match) {
        const event = match.event;
        let next = context.state;
        if (event.type === "step/start") {
          // A new Step means any earlier reply was not the Turn's final answer.
          next = { ...next, latestStepStartSeq: event.seq, answerAnchorSeq: null };
        } else if (event.type === "assistant/message" && next.answerAnchorSeq === null && isFinalAssistantMessage(event)) {
          // The reply's Step began before any live chunk or settled message
          // that anchors the built-in Assistant node. -0.05 keeps the player
          // between the process rows and the answer, matching where the Chat
          // transcript ends process disclosure and starts the final reply.
          const stepStartSeq =
            next.latestStepStartSeq !== null && next.latestStepStartSeq < event.seq
              ? next.latestStepStartSeq
              : event.seq;
          next = { ...next, answerAnchorSeq: stepStartSeq - 0.05 };
        }
        const songs = songsFromToolResult(event);
        if (songs && songs.length > 0) {
          const merged = mergeSongSnapshots(next.songs, songs);
          if (merged !== next.songs) next = { ...next, songs: merged };
          if (next.firstResultSeq === null) next = { ...next, firstResultSeq: event.seq };
        }
        return next;
      },
      buildViewNode(context) {
        if (context.start === undefined || context.state === undefined || context.state.songs.length === 0) return null;
        const state = context.state;
        return {
          key: context.key,
          id: context.id,
          kind: NODE_KIND,
          target: "chat",
          anchorSeq: state.answerAnchorSeq ?? state.firstResultSeq ?? context.start.event.seq,
          location: context.start.location,
          groupTree: "turn",
          visibility: "visible",
          data: { turn: state.turn, songs: state.songs },
        };
      },
    };

    /** Keyed live Chat renderer; the Node stays mounted while songs refresh. */
    function AceMusicNodeView(props) {
      const songs =
        props.node && props.node.data && Array.isArray(props.node.data.songs)
          ? props.node.data.songs.filter((song) => song && typeof song.id === "string")
          : [];
      if (songs.length === 0) return null;
      return h(AceMusicPlayerCard, { songs });
    }

    return {
      inject: ["slots", "uiConversation"],
      apply(ctx) {
        ctx.uiConversation.events.register(aceMusicPlayerDefinition);
        ctx.slots.inject("conversation.chat.node", () =>
          ctx.slots.register(
            {
              name: "conversation.chat.node",
              key: NODE_KIND,
            },
            AceMusicNodeView,
          ),
        );
      },
    };
  },
});
