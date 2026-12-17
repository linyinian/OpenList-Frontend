import { Box } from "@hope-ui/solid"
import { createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { useRouter, useLink } from "~/hooks"
import { getMainColor, getSettingBool, objStore, password } from "~/store"
import { ObjType } from "~/types"
import { ext, fsGet, pathDir, pathJoin, safeJsonParse } from "~/utils"
import Artplayer from "artplayer"
import { type Option } from "artplayer/types/option"
import { type Setting } from "artplayer/types/setting"
import { type Events } from "artplayer/types/events"
import artplayerProxyMediabunny from "~/components/artplayer-proxy-mediabunny"
import { attachMediabunnyAudio } from "~/components/artplayer-proxy-mediabunny/AudioPatch"
import { prefetchVideoChunks } from "~/components/artplayer-proxy-mediabunny/Prefetcher"
import artplayerPluginDanmuku from "artplayer-plugin-danmuku"

// MediaBunny 播放器模式：三档选择
//   "disabled"   - 禁用（使用原生 <video>，默认）
//   "audio_only" - 仅解码音频（避免问题视频轨道崩溃，canvas 仅显示 poster）
//   "full"       - 全部解码（音频 + 视频）
const MEDIABUNNY_KEY = "use_mediabunny_player"
type MediaBunnyMode = "disabled" | "audio_only" | "full"
function getMediaBunnyMode(): MediaBunnyMode {
  const v = localStorage.getItem(MEDIABUNNY_KEY)
  if (v === "audio_only") return "audio_only"
  // 向下兼容旧版"true/false"布尔值
  if (v === "true" || v === "full") return "full"
  return "disabled"
}
function setMediaBunnyMode(mode: MediaBunnyMode) {
  localStorage.setItem(MEDIABUNNY_KEY, mode)
}
function isMediaBunnyEnabled(): boolean {
  return getMediaBunnyMode() !== "disabled"
}
import { type Option as DanmukuOption } from "artplayer-plugin-danmuku"
import artplayerPluginAss from "~/components/artplayer-plugin-ass"
import mpegts from "mpegts.js"
import Hls from "hls.js"
import { currentLang } from "~/app/i18n"
import { AutoHeightPlugin, VideoBox } from "./video_box"
import {
  clearProgress,
  getProgress,
  isRememberEnabled,
  resolveResumeTime,
  saveProgress,
} from "./play_progress"
import { fixPlaybackRateLabel, rememberPlaybackRate } from "./playback_rate"
import { ArtPlayerIconsSubtitle } from "~/components/icons"
import { useNavigate } from "@solidjs/router"
import "./artplayer.css"
import { registerAc3Decoder } from "@mediabunny/ac3"
import { requestTranscodePlay } from "~/utils/media_api"
import { useT } from "~/hooks"
// AC3 解码器改为按需注册：模块 import 期不产生任何副作用
let ac3Registered = false
function ensureAc3Decoder() {
  if (ac3Registered || !isMediaBunnyEnabled()) return
  ac3Registered = true
  registerAc3Decoder()
}

// 空格键暂停的判定窗口(ms):artplayer 的 hotkey 事件与随后排队的 video:pause 只隔毫秒级。
// 这个窗口用于兜住「按了空格但其实没暂停」的情况,避免标记残留影响后续的暂停。
const HOTKEY_PAUSE_WINDOW = 1000

// ── 直链过期自动续播(2026-09-30 Allen 反馈)──────────────────────────────────
// 云盘/对象存储签发的 raw_url 是**带时效**的直链(实测天翼云盘 139Yun 为 S3 预签名,
// `X-Amz-Expires=900` 即 15 分钟)。播放中一旦连接被断开(暂停、切后台、seek),
// 恢复时浏览器要重新发起 Range 请求,此刻旧签名已过期 → 403 → <video> 抛 error。
// 而 artplayer 内置的重连(`art.url = option.url`)复用的是同一个已过期 URL——
// switchUrl 遇到相同 url 会直接 no-op,于是每秒「空转」一次、重试 5 次全失败,
// 最后提示「视频加载失败」,只能刷新页面重新取直链。
// 这里向后端重新要一份新鲜直链,保位置无缝续播,有两条入口:
//  ① 点播放时**预判**:直链已过期/即将过期(剩余 <30s)→ 立刻续期。
//     实测「报错后再救」全程约 1.4s(fsGet 仅 ~100ms,大头是换源重载的 ~1.3s),
//     预判能省掉浏览器试错 403 的往返,更重要的是避免「先播几秒缓冲 → 拖到尽头卡住」。
//  ② `video:error` 兜底:预判覆盖不到的情况(解析不出有效期、播放中途断流等)。
const STREAM_RECOVERY_MAX = 5 // 单次页面会话内自动恢复的次数上限(防异常循环)
const STREAM_RECOVERY_COOLDOWN = 3000 // 两次恢复的最小间隔(ms)
const NOTICE_CLEAR_DELAY = 1200 // 清掉 artplayer「重新连接: N」提示的延迟(ms)
/** 直链剩余寿命不足该值时,点播放就主动续期(ms) —— 避免"先播几秒缓冲再卡住" */
const REFRESH_BEFORE_EXPIRY = 30 * 1000

/**
 * 解析直链里携带的签名过期时刻(ms 时间戳);返回 0 表示未知或永不过期。
 * 覆盖两类：
 *  - 云盘 S3 预签名：`X-Amz-Date=20260930T124846Z` + `X-Amz-Expires=900`(秒)
 *  - OpenList 自身签名：`sign=<hmac>:<过期 unix 秒>`(0 = 永不过期)
 * 解析不出就返回 0 → 调用方不做预判，只保留报错兜底，不会误伤。
 */
const parseLinkExpiry = (url: string): number => {
  if (!url) return 0
  try {
    const u = new URL(url, location.origin)
    const expires = u.searchParams.get("X-Amz-Expires")
    const date = u.searchParams.get("X-Amz-Date")
    if (expires && date) {
      const m = date.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/)
      if (m) {
        const base = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
        const sec = Number(expires)
        if (base > 0 && Number.isFinite(sec) && sec > 0)
          return base + sec * 1000
      }
    }
    const sign = u.searchParams.get("sign")
    if (sign) {
      const mm = sign.match(/:(\d+)$/)
      if (mm) {
        const sec = Number(mm[1])
        return sec > 0 ? sec * 1000 : 0
      }
    }
  } catch {
    // 非法 URL：按"未知"处理
  }
  return 0
}

const Preview = () => {
  const t = useT()
  const { pathname, searchParams } = useRouter()
  const { proxyLink } = useLink()
  const navigate = useNavigate()
  const videos = createMemo(() =>
    objStore.objs.filter((obj) => obj.type === ObjType.VIDEO),
  )
  const next_video = () => {
    const index = videos().findIndex((f) => f.name === objStore.obj.name)
    if (index < videos().length - 1) {
      navigate(
        pathJoin(pathDir(location.pathname), videos()[index + 1].name) +
          "?auto_fullscreen=" +
          player.fullscreen,
      )
    }
  }
  const previous_video = () => {
    const index = videos().findIndex((f) => f.name === objStore.obj.name)
    if (index > 0) {
      navigate(
        pathJoin(pathDir(location.pathname), videos()[index - 1].name) +
          "?auto_fullscreen=" +
          player.fullscreen,
      )
    }
  }
  // 组件卸载标记：onMount 里的异步操作结束后据此决定是否继续初始化播放器
  let disposed = false
  let player: Artplayer
  let flvPlayer: mpegts.Player
  let hlsPlayer: Hls
  // 直链续期时用于延后清掉 artplayer 的「重新连接」提示(需在 onCleanup 里清理)
  let noticeTimer: number | undefined
  let option: Option = {
    id: pathname(),
    container: "#video-player",
    url: objStore.raw_url,
    title: objStore.obj.name,
    volume: 1.0,
    autoplay: getSettingBool("video_autoplay"),
    autoSize: false,
    autoMini: true,
    loop: false,
    flip: true,
    playbackRate: true,
    aspectRatio: true,
    screenshot: true,
    setting: true,
    hotkey: true,
    pip: true,
    mutex: true,
    fullscreen: true,
    fullscreenWeb: true,
    subtitleOffset: true,
    miniProgressBar: false,
    playsInline: true,
    theme: getMainColor(),
    // layers: [],
    // settings: [],
    // contextmenu: [],
    controls: [
      {
        name: "previous-button",
        index: 10,
        position: "left",
        html: '<svg fill="none" stroke-width="2" xmlns="http://www.w3.org/2000/svg" height="22" width="22" class="icon icon-tabler icon-tabler-player-track-prev-filled" width="1em" height="1em" viewBox="0 0 24 24" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" style="overflow: visible; color: currentcolor;"><path stroke="none" d="M0 0h24v24H0z" fill="none"></path><path d="M20.341 4.247l-8 7a1 1 0 0 0 0 1.506l8 7c.647 .565 1.659 .106 1.659 -.753v-14c0 -.86 -1.012 -1.318 -1.659 -.753z" stroke-width="0" fill="currentColor"></path><path d="M9.341 4.247l-8 7a1 1 0 0 0 0 1.506l8 7c.647 .565 1.659 .106 1.659 -.753v-14c0 -.86 -1.012 -1.318 -1.659 -.753z" stroke-width="0" fill="currentColor"></path></svg>',
        tooltip: "Previous",
        click: function () {
          previous_video()
        },
      },
      {
        name: "next-button",
        index: 11,
        position: "left",
        html: '<svg fill="none" stroke-width="2" xmlns="http://www.w3.org/2000/svg" height="22" width="22" class="icon icon-tabler icon-tabler-player-track-next-filled" width="1em" height="1em" viewBox="0 0 24 24" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" style="overflow: visible; color: currentcolor;"><path stroke="none" d="M0 0h24v24H0z" fill="none"></path><path d="M2 5v14c0 .86 1.012 1.318 1.659 .753l8 -7a1 1 0 0 0 0 -1.506l-8 -7c-.647 -.565 -1.659 -.106 -1.659 .753z" stroke-width="0" fill="currentColor"></path><path d="M13 5v14c0 .86 1.012 1.318 1.659 .753l8 -7a1 1 0 0 0 0 -1.506l-8 -7c-.647 -.565 -1.659 -.106 -1.659 .753z" stroke-width="0" fill="currentColor"></path></svg>',
        tooltip: "Next",
        click: function () {
          next_video()
        },
      },
    ],
    quality: [],
    // highlight: [],
    plugins: [AutoHeightPlugin],
    ...(getMediaBunnyMode() === "full"
      ? { proxy: artplayerProxyMediabunny() }
      : {}),
    whitelist: [],
    settings: [],
    // subtitle:{}
    moreVideoAttr: {
      // @ts-ignore
      "webkit-playsinline": true,
      playsInline: true,
      crossOrigin: "anonymous",
    },
    type: ext(objStore.obj.name),
    customType: {
      flv: function (video: HTMLMediaElement, url: string) {
        flvPlayer = mpegts.createPlayer(
          {
            type: "flv",
            url: url,
          },
          { referrerPolicy: "same-origin" },
        )
        flvPlayer.attachMediaElement(video)
        flvPlayer.load()
      },
      m2ts: function (video: HTMLMediaElement, url: string) {
        flvPlayer?.destroy()
        flvPlayer = mpegts.createPlayer(
          {
            type: "m2ts",
            url: url,
          },
          { referrerPolicy: "same-origin" },
        )
        flvPlayer.attachMediaElement(video)
        flvPlayer.load()
      },
      m3u8: function (video: HTMLMediaElement, url: string) {
        hlsPlayer = new Hls()
        hlsPlayer.loadSource(url)
        hlsPlayer.attachMedia(video)
        if (!video.src) {
          video.src = url
        }
      },
    },
    lang: ["en", "zh-cn", "zh-tw"].includes(currentLang().toLowerCase())
      ? (currentLang().toLowerCase() as string)
      : "en",
    lock: true,
    fastForward: true,
    // 注意:不要开 `autoPlayback`,它会在打开视频时弹出「上次看到 xx / 跳转播放」
    // 的询问浮层。进度记忆改由 ./play_progress 静默处理。
    autoOrientation: true,
    airplay: true,
  }
  const subtitle = objStore.related.filter((obj) => {
    for (const ext of [".srt", ".ass", ".vtt"]) {
      if (obj.name.endsWith(ext)) {
        return true
      }
    }
    return false
  })
  const danmu = objStore.related.find((obj) => {
    for (const ext of [".xml"]) {
      if (obj.name.endsWith(ext)) {
        return true
      }
    }
    return false
  })

  // TODO: add a switch in manage panel to choose whether to enable `libass-wasm`
  const enableEnhanceAss = true

  if (subtitle.length != 0) {
    let isEnhanceAssMode = false

    // set default subtitle
    const defaultSubtitle = subtitle[0]
    if (enableEnhanceAss && ext(defaultSubtitle.name).toLowerCase() === "ass") {
      isEnhanceAssMode = true
      option.plugins?.push(
        artplayerPluginAss({
          // debug: true,
          subUrl: proxyLink(defaultSubtitle, true),
        }),
      )
    } else {
      option.subtitle = {
        url: proxyLink(defaultSubtitle, true),
        type: ext(defaultSubtitle.name),
        escape: false,
      }
    }

    // render subtitle toggle menu
    const innerMenu: Setting[] = [
      {
        id: "setting_subtitle_display",
        html: "Display",
        tooltip: "Show",
        switch: true,
        onSwitch: function (item: Setting) {
          item.tooltip = item.switch ? "Hide" : "Show"
          setSubtitleVisible(!item.switch)

          // sync menu subtitle tooltip
          const menu_sub = option.settings?.find(
            (_) => _.id === "setting_subtitle",
          )
          menu_sub && (menu_sub.tooltip = item.tooltip)

          return !item.switch
        },
      },
    ]
    subtitle.forEach((item, i) => {
      innerMenu.push({
        default: i === 0,
        html: (
          <span
            title={item.name}
            style={{
              "max-width": "200px",
              overflow: "hidden",
              "text-overflow": "ellipsis",
              "word-break": "break-all",
              "white-space": "normal",
              display: "-webkit-box",
              "-webkit-line-clamp": "2",
              "-webkit-box-orient": "vertical",
              "font-size": "12px",
            }}
          >
            {item.name}
          </span>
        ) as HTMLElement,
        name: item.name,
        url: proxyLink(item, true),
      })
    })

    option.settings?.push({
      id: "setting_subtitle",
      html: "Subtitle",
      tooltip: "Show",
      icon: ArtPlayerIconsSubtitle({ size: 24 }) as HTMLElement,
      selector: innerMenu,
      onSelect: function (item: Setting) {
        if (enableEnhanceAss && ext(item.name).toLowerCase() === "ass") {
          isEnhanceAssMode = true
          this.emit("artplayer-plugin-ass:switch" as keyof Events, item.url)
          setSubtitleVisible(true)
        } else {
          isEnhanceAssMode = false
          this.subtitle.switch(item.url, { name: item.name })
          this.once("subtitleLoad", setSubtitleVisible.bind(this, true))
        }

        const switcher = innerMenu.find(
          (_) => _.id === "setting_subtitle_display",
        )

        if (switcher && !switcher.switch) switcher.$html?.click?.()

        // sync from display switcher
        return switcher?.tooltip
      },
    })

    function setSubtitleVisible(visible: boolean) {
      const type = isEnhanceAssMode ? "ass" : "webvtt"

      switch (type) {
        case "ass":
          player.subtitle.show = false
          player.emit("artplayer-plugin-ass:visible" as keyof Events, visible)
          break

        case "webvtt":
        default:
          player.subtitle.show = visible
          player.emit("artplayer-plugin-ass:visible" as keyof Events, false)
          break
      }
    }
  }

  if (danmu) {
    option.plugins?.push(
      artplayerPluginDanmuku({
        speed: 5,
        opacity: 1,
        fontSize: 25,
        mode: 0,
        antiOverlap: false,
        synchronousPlayback: false,
        theme: "dark",
        heatmap: true,
        // 配置来自 localStorage，可能被旧版本或用户改坏，解析失败时忽略即可
        ...safeJsonParse<Partial<DanmukuOption>>(
          localStorage.getItem("danmuku_config"),
        ),
        emitter: false,
        danmuku: proxyLink(danmu, true),
      }),
    )
  }
  // 添加 MediaBunny 播放器三档模式选择到设置菜单
  const mediabunnyModeKey = (m: MediaBunnyMode) =>
    m === "disabled"
      ? "media.video.decode_disabled"
      : m === "audio_only"
        ? "media.video.decode_audio_only"
        : "media.video.decode_all"
  option.settings?.push({
    id: "setting_mediabunny",
    html: t("media.video.mediabunny_player"),
    tooltip: t(mediabunnyModeKey(getMediaBunnyMode())),
    icon: '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
    selector: (["disabled", "audio_only", "full"] as MediaBunnyMode[]).map(
      (m) => ({
        html: t(mediabunnyModeKey(m)),
        name: m,
        default: getMediaBunnyMode() === m,
      }),
    ),
    onSelect: function (item: Setting) {
      const newMode = item.name as MediaBunnyMode
      setMediaBunnyMode(newMode)
      setTimeout(() => {
        if (confirm(t("media.video.mode_reload_confirm"))) {
          location.reload()
        }
      }, 100)
      return t(mediabunnyModeKey(newMode))
    },
  })

  onMount(async () => {
    // ---- 云端转码判断 ----
    // 播放前先调用后端转码决策接口，如果需要转码则使用 HLS master_url 播放
    let useTranscode = false
    try {
      const tcResp = await requestTranscodePlay(pathname())
      if (
        tcResp.code === 200 &&
        tcResp.data?.transcode &&
        tcResp.data.master_url
      ) {
        useTranscode = true
        option.url = tcResp.data.master_url
        option.type = "m3u8"
        // MediaBunny full 模式会用 canvas proxy 接管 video 元素，HLS.js 将无法挂载。
        // 转码走 HLS，必须移除该 proxy（与媒体库播放器保持一致）。
        delete (option as { proxy?: unknown }).proxy
        console.log(
          `[transcode] 使用云端转码播放: job=${tcResp.data.job_id}, profile=${tcResp.data.profile}`,
        )
      }
    } catch (e) {
      // 转码接口失败（可能未开启），静默降级到直链播放
      console.debug("[transcode] 转码接口不可用，使用直链播放", e)
    }

    // 等待转码响应期间用户可能已离开页面：onCleanup 早已执行，
    // 此时再创建实例就没有人会销毁它，必须放弃初始化。
    if (disposed) return

    // 预下载视频文件的前几个区块（仅直链模式，转码模式由 HLS.js 管理）
    if (!useTranscode && objStore.raw_url) {
      void prefetchVideoChunks(objStore.raw_url, {
        byteRange: 8 * 1024 * 1024,
        timeoutMs: 3000,
      })
    }
    ensureAc3Decoder()
    player = new Artplayer(option)
    // "仅音频"模式：原生 <video> 解码视频，mediabunny 只提供音轨（仅直链模式）
    if (
      !useTranscode &&
      getMediaBunnyMode() === "audio_only" &&
      objStore.raw_url
    ) {
      attachMediabunnyAudio(player, objStore.raw_url)
    }
    // 倍速菜单里的 1.75 需要修正显示标签(artplayer 默认会显示成 "1.8")
    fixPlaybackRateLabel(player)
    // 记住上次选择的倍速,打开/换源后静默恢复
    rememberPlaybackRate(player)

    // 静默记住 / 恢复播放进度(替代 artplayer 内置 autoPlayback 的询问浮层)
    let resumeId: string | undefined
    let resumeTarget = 0
    let lastSaved = 0
    const currentId = () => {
      const id = player.option.id
      return id === undefined || id === null ? undefined : String(id)
    }
    player.on("video:timeupdate", () => {
      if (!player.playing || !remember()) return
      const now = Date.now()
      if (now - lastSaved < 1000) return // timeupdate 约 4 次/秒,节流到 1 秒
      lastSaved = now
      // 一并记录总时长,供首页「上次观看」显示进度比例(缺失也不影响续播)
      saveProgress(currentId(), player.currentTime, player.duration)
    })
    // metadata 就绪后才能算出目标位置(那时才拿得到 duration)
    player.on("video:loadedmetadata", () => {
      const id = currentId()
      if (!id || resumeId === id) return
      resumeId = id
      resumeTarget = remember() ? resolveResumeTime(id, player.duration) : 0
    })
    // ⚠️ 真正的 seek 必须等到数据可播(loadeddata / canplay):
    // 在 loadedmetadata 阶段赋 currentTime 会被浏览器随后的「初始 seek 到 0」冲掉
    const applyResume = () => {
      if (!resumeId || resumeTarget <= 0) return
      if (player.video.readyState < 2) return
      if (Math.abs(player.currentTime - resumeTarget) <= 1.5) {
        // 已经到位(或用户已经拖到这附近),不再干预
        resumeTarget = 0
        return
      }
      player.seek = resumeTarget
    }
    player.on("video:loadeddata", applyResume)
    player.on("video:canplay", applyResume)

    // ── 控制栏显示时机定制(Allen 2026-09-24 指定)────────────────────────────
    // artplayer 默认行为:鼠标移出不收(等 CONTROL_HIDE_TIME=3s 超时)、任何暂停都强制显示控制栏。
    // 这里改成:① 播放中鼠标移出播放器 → 立即收起;② 空格键暂停 → 不强制显示控制栏。
    const hideControls = () => {
      // 设置面板以控制栏为锚点,面板开着时收起会留下一个悬空的面板
      if (player.setting.show) return
      player.controls.show = false
    }
    player.on("hover", (state, event) => {
      // 仅处理「指针离开播放器」:暂停时保持默认、按住鼠标(拖进度条拖出边界)时不打扰
      if (state || !player.playing || (event as MouseEvent).buttons !== 0)
        return
      hideControls()
    })
    // 空格暂停的识别:hotkey 事件在 art.toggle() 之后同步 emit,而 video:pause 是媒体事件(异步排队),
    // 所以标记一定先就位、后消费;时间窗兜住「按了空格但没暂停」的情况。
    let hotkeyPauseAt = 0
    player.on("hotkey", (event) => {
      if (event.code === "Space") hotkeyPauseAt = Date.now()
    })
    player.on("video:play", () => {
      hotkeyPauseAt = 0
    })
    // 库内部那句 `art.controls.show = true` 注册在构造期,本回调注册在其后 → 后执行、可覆盖它
    player.on("video:pause", () => {
      if (Date.now() - hotkeyPauseAt > HOTKEY_PAUSE_WINDOW) return
      hotkeyPauseAt = 0
      hideControls()
    })

    // 注意每个分支都要 break：旧代码缺少 break 导致 true 一路穿透并被重置为 false
    const auto_fullscreen = searchParams["auto_fullscreen"] === "true"
    player.on("ready", () => {
      player.fullscreen = auto_fullscreen
    })
    if (danmu) {
      player.on("artplayerPluginDanmuku:config", (option) => {
        const {
          speed,
          margin,
          opacity,
          mode,
          modes,
          fontSize,
          antiOverlap,
          synchronousPlayback,
          heatmap,
          visible,
        } = option as DanmukuOption
        localStorage.setItem(
          "danmuku_config",
          JSON.stringify({
            speed,
            margin,
            opacity,
            mode,
            modes,
            fontSize,
            antiOverlap,
            synchronousPlayback,
            heatmap,
            visible,
          }),
        )
      })
    }
    player.on("video:ended", () => {
      // 已看完,清掉进度,下次从头播
      clearProgress(currentId())
      if (!autoNext()) return
      next_video()
    })
    player.on("error", () => {
      if (player.video.crossOrigin) {
        console.log(
          "Error detected. Trying to remove Cross-Origin attribute. Screenshot may not be available.",
        )
        player.video.crossOrigin = null
      }
    })

    // ── 直链过期自动续播 ───────────────────────────────────────────────────
    // 见文件头部注释:云盘直链带时效,过期后 artplayer 内置重连(复用同一个 URL)
    // 必然失败,只能刷新页面。这里改为报错时向后端重新要一份新鲜直链,保位置续播。
    //
    // ⚠️ 回位不能走 `player.seek`:artplayer 的 currentTime setter 会做
    //    `clamp(t, 0, art.duration)`,而 duration 未就绪时它取到 0 → 位置被夹成 0
    //    (实测:恢复后停在 1s 而不是 62s)。这里直接写原生 video.currentTime,
    //    并显式等到 duration 可用才执行。
    let recoverSeekTo = 0
    const tryRecoverSeek = () => {
      if (recoverSeekTo <= 0) return
      const v = player.video
      if (!v || v.readyState < 2) return
      if (!Number.isFinite(v.duration) || v.duration <= 0) return
      if (Math.abs(v.currentTime - recoverSeekTo) <= 1.5) {
        recoverSeekTo = 0
        return
      }
      v.currentTime = Math.min(recoverSeekTo, Math.max(0, v.duration - 0.5))
    }
    player.on("video:loadeddata", tryRecoverSeek)
    player.on("video:canplay", tryRecoverSeek)
    player.on("video:timeupdate", tryRecoverSeek) // 兜底:上面两个事件可能早于 duration 就绪

    let recovering = false
    let recoveryLeft = STREAM_RECOVERY_MAX
    let lastRecoveryAt = 0
    /** 当前直链的签名过期时刻(ms);0 = 未知或永不过期 */
    let linkExpiresAt = 0

    const rememberLinkExpiry = () => {
      linkExpiresAt = parseLinkExpiry(
        player.video.src || player.option.url || "",
      )
    }
    player.on("video:loadedmetadata", rememberLinkExpiry)
    player.on("video:loadeddata", rememberLinkExpiry)

    /**
     * 重新取一份新鲜直链并保位置续播。
     * @param reason `proactive` = 点播放时预判已过期(主动);`error` = 媒体已报错(兜底)
     */
    const recoverStream = async (reason: "proactive" | "error") => {
      // 转码模式下实际播放的是后端 HLS(master_url),不可回落/切换到直链 raw_url
      if (useTranscode) return
      if (recovering || recoveryLeft <= 0) return
      if (Date.now() - lastRecoveryAt < STREAM_RECOVERY_COOLDOWN) return
      recovering = true
      recoveryLeft -= 1
      lastRecoveryAt = Date.now()
      try {
        const id = currentId()
        // 主动续期时 currentTime 仍准确;报错兜底时可能已被浏览器重置为 0(赋新 src 会 emptied)
        const pos =
          player.currentTime > 0 ? player.currentTime : getProgress(id)
        if (reason === "proactive") {
          player.pause()
          // 让用户看到「正在加载」,而不是点了没反应
          player.loading.show = true
        }
        const resp = await fsGet(pathname(), password())
        const fresh = resp?.data?.raw_url
        // 直链与当前一致 → 不是「签名过期」这一类问题,交回 artplayer 自身重连兜底
        if (resp?.code !== 200 || !fresh || fresh === player.option.url) {
          recoveryLeft += 1 // 没真正恢复,退还额度
          return
        }
        if (pos > 0) recoverSeekTo = pos
        await player.switchUrl(fresh)
        rememberLinkExpiry() // 新直链有效期要重算,否则下一次点播放会误判
        tryRecoverSeek() // switchUrl 在 canplay 时 resolve,此刻 duration 已就绪
        if (pos > 0) await player.play().catch(() => undefined)
        // artplayer 内置重连会在报错约 1s 后弹「重新连接: N」,这里延后清掉
        if (noticeTimer !== undefined) clearTimeout(noticeTimer)
        noticeTimer = window.setTimeout(() => {
          if (player.notice.show) player.notice.show = ""
        }, NOTICE_CLEAR_DELAY)
      } catch (e) {
        console.warn("[video] 直链续期失败,请刷新页面重试:", e)
      } finally {
        recovering = false
        player.loading.show = false
      }
    }

    // ① 兜底:媒体报错(预判没覆盖到的情况,如播放中途断流)
    player.on("video:error", () => {
      void recoverStream("error")
    })

    // ② 主动:点播放时直链已过期/即将过期 → 立刻续期,不等浏览器试错 403
    //    否则用户会先看到几秒缓冲画面、拖到尽头才卡住,再进入恢复
    player.on("video:play", () => {
      if (
        linkExpiresAt > 0 &&
        Date.now() >= linkExpiresAt - REFRESH_BEFORE_EXPIRY
      ) {
        void recoverStream("proactive")
      }
    })
  })
  onCleanup(() => {
    disposed = true
    if (noticeTimer !== undefined) clearTimeout(noticeTimer)
    if (player) {
      player.fullscreenWeb = false
      player.fullscreen = false
      player.pip && (player.pip = false)
      if (player.video) player.video.src = ""
      player.destroy()
    }
    flvPlayer?.destroy()
    hlsPlayer?.destroy()
  })
  const [autoNext, setAutoNext] = createSignal()
  const [remember, setRemember] = createSignal(isRememberEnabled())
  return (
    <VideoBox
      onAutoNextChange={setAutoNext}
      onRememberProgressChange={setRemember}
    >
      <Box w="$full" h="60vh" id="video-player" />
    </VideoBox>
  )
}

export default Preview
