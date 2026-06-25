import { schedules, logger, idempotencyKeys } from "@trigger.dev/sdk";
import { XMLParser } from "fast-xml-parser";
import { Resend } from "resend";
import { processVideo, type VideoCandidate, type ProcessVideoResult } from "./process-video.js";

// Daily cron is 24h apart; a 25h lookback covers the boundary so a video
// published right around the previous run isn't missed.
const LOOKBACK_HOURS = 25;

export const checkChannels = schedules.task({
  id: "check-channels",
  cron: { pattern: "0 8 * * *", timezone: "America/New_York" },
  run: async () => {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set");
    const resendApiKey = process.env.RESEND_API_KEY;
    if (!resendApiKey) throw new Error("RESEND_API_KEY is not set");
    const toEmail = process.env.DIGEST_TO_EMAIL;
    if (!toEmail) throw new Error("DIGEST_TO_EMAIL is not set");
    const fromEmail = process.env.DIGEST_FROM_EMAIL;
    if (!fromEmail) throw new Error("DIGEST_FROM_EMAIL is not set");
    const channelIdsRaw = process.env.YOUTUBE_CHANNEL_IDS;
    if (!channelIdsRaw) throw new Error("YOUTUBE_CHANNEL_IDS is not set");

    const channelIds = channelIdsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const channelNames = (process.env.YOUTUBE_CHANNEL_NAMES ?? "").split(",").map((s) => s.trim());
    const channels = channelIds.map((channelId, i) => ({
      channelId,
      channelName: channelNames[i] || channelId,
    }));

    const candidates = await collectCandidates(channels);
    logger.log("Collected candidate videos", { checked: channels.length, candidates: candidates.length });

    if (candidates.length === 0) {
      logger.log("No candidate videos found in the lookback window.");
      return { sent: false, checked: channels.length, candidates: 0, substantive: 0 };
    }

    // scope: "global" is required here — by default an idempotency key is
    // scoped to the current run (only deduping retries of *this* run), which
    // would not prevent reprocessing the same video across separate daily
    // runs when it falls in two consecutive lookback windows.
    const batchItems = await Promise.all(
      candidates.map(async (candidate) => ({
        payload: candidate,
        options: {
          idempotencyKey: await idempotencyKeys.create(`video-${candidate.videoId}`, {
            scope: "global",
          }),
        },
      }))
    );

    const batchResult = await processVideo.batchTriggerAndWait(batchItems);

    const substantive: ProcessVideoResult[] = [];
    for (const run of batchResult.runs) {
      if (run.ok && run.output.isSubstantiveInterview) {
        substantive.push(run.output);
      } else if (!run.ok) {
        logger.warn("process-video run failed", { error: run.error });
      }
    }

    if (substantive.length === 0) {
      logger.log("No substantive ETF manager interviews found today — skipping email.");
      return { sent: false, checked: channels.length, candidates: candidates.length, substantive: 0 };
    }

    await sendDigest({ resendApiKey, fromEmail, toEmail, videos: substantive });
    logger.log("Digest email sent", { substantive: substantive.length });

    return {
      sent: true,
      checked: channels.length,
      candidates: candidates.length,
      substantive: substantive.length,
    };
  },
});

async function collectCandidates(
  channels: { channelId: string; channelName: string }[]
): Promise<VideoCandidate[]> {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });
  const lookbackCutoff = Date.now() - LOOKBACK_HOURS * 60 * 60 * 1000;
  const candidatesByVideoId = new Map<string, VideoCandidate>();

  // Plain HTTP fetches in parallel — only triggerAndWait/batchTriggerAndWait/wait.*
  // calls are banned from Promise.all, not ordinary fetch().
  await Promise.all(
    channels.map(async ({ channelId, channelName }) => {
      try {
        const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
        if (!res.ok) {
          logger.warn("Channel feed fetch failed", { channelId, channelName, status: res.status });
          return;
        }

        const xml = await res.text();
        const parsed = parser.parse(xml);
        const entries = parsed?.feed?.entry;
        const entryList: any[] = Array.isArray(entries) ? entries : entries ? [entries] : [];

        for (const entry of entryList) {
          const videoId = entry["yt:videoId"];
          const published = entry.published;
          if (!videoId || !published || candidatesByVideoId.has(videoId)) continue;

          const publishedAt = new Date(published);
          if (Number.isNaN(publishedAt.getTime()) || publishedAt.getTime() < lookbackCutoff) continue;

          const link = Array.isArray(entry.link) ? entry.link[0] : entry.link;
          const url: string = link?.["@_href"] ?? `https://www.youtube.com/watch?v=${videoId}`;
          const description: string = entry["media:group"]?.["media:description"] ?? "";

          candidatesByVideoId.set(videoId, {
            videoId,
            title: entry.title ?? "(untitled)",
            channelName,
            channelId,
            url,
            publishedAt: publishedAt.toISOString(),
            description,
          });
        }
      } catch (error) {
        logger.warn("Channel feed processing failed", {
          channelId,
          channelName,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })
  );

  return Array.from(candidatesByVideoId.values());
}

async function sendDigest(params: {
  resendApiKey: string;
  fromEmail: string;
  toEmail: string;
  videos: ProcessVideoResult[];
}): Promise<void> {
  const { resendApiKey, fromEmail, toEmail, videos } = params;
  const resend = new Resend(resendApiKey);

  const todayLabel = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  const itemsHtml = videos
    .map(
      (v) => `
      <div style="margin-bottom: 24px; padding-bottom: 16px; border-bottom: 1px solid #e5e5e5;">
        <h3 style="margin: 0 0 4px;"><a href="${v.url}">${escapeHtml(v.title)}</a></h3>
        <p style="margin: 0 0 8px; color: #666; font-size: 13px;">${escapeHtml(v.channelName)}</p>
        <p style="margin: 0;">${escapeHtml(v.summary ?? "")}</p>
      </div>`
    )
    .join("\n");

  const html = `<div style="font-family: sans-serif; max-width: 600px;">
    <h2>ETF Manager Interview Digest — ${todayLabel}</h2>
    ${itemsHtml}
  </div>`;

  const subject = `ETF Manager Interview Digest — ${videos.length} video${
    videos.length === 1 ? "" : "s"
  } — ${todayLabel}`;

  const { error } = await resend.emails.send({ from: fromEmail, to: [toEmail], subject, html });
  if (error) {
    throw new Error(`Resend failed to send digest email: ${JSON.stringify(error)}`);
  }
}

function escapeHtml(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
