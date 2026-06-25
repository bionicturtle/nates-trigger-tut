import { task, logger } from "@trigger.dev/sdk";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod/v4";
import { getSubtitles } from "youtube-caption-extractor";

const MAX_TRANSCRIPT_CHARS = 12_000;

const ClassificationResult = z.object({
  isSubstantiveInterview: z.boolean(),
  reason: z.string(),
  summary: z.string().nullable(),
});

export type VideoCandidate = {
  videoId: string;
  title: string;
  channelName: string;
  channelId: string;
  url: string;
  publishedAt: string;
  description: string;
};

export type ProcessVideoResult = {
  videoId: string;
  title: string;
  channelName: string;
  url: string;
  isSubstantiveInterview: boolean;
  reason: string;
  summary: string | null;
};

export const processVideo = task({
  id: "process-video",
  run: async (payload: VideoCandidate): Promise<ProcessVideoResult> => {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");

    const { videoId, title, channelName, url, description } = payload;

    let transcriptText: string | null = null;
    try {
      const subtitles = await getSubtitles({ videoID: videoId, lang: "en" });
      const joined = subtitles
        .map((s) => s.text)
        .join(" ")
        .trim();
      transcriptText = joined.length > 0 ? joined : null;
    } catch (error) {
      logger.warn("Transcript fetch failed, falling back to title + description", {
        videoId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (transcriptText && transcriptText.length > MAX_TRANSCRIPT_CHARS) {
      transcriptText = transcriptText.slice(0, MAX_TRANSCRIPT_CHARS);
    }

    const client = new Anthropic({ apiKey });

    const response = await client.messages.parse({
      model: "claude-haiku-4-5",
      max_tokens: 1024,
      messages: [
        {
          role: "user",
          content: buildPrompt({ title, channelName, description, transcriptText }),
        },
      ],
      output_config: { format: zodOutputFormat(ClassificationResult) },
    });

    const result = response.parsed_output;
    if (!result) {
      throw new Error(`Claude returned no parsed classification for video ${videoId}`);
    }

    logger.log("Classified video", {
      videoId,
      title,
      isSubstantiveInterview: result.isSubstantiveInterview,
    });

    return {
      videoId,
      title,
      channelName,
      url,
      isSubstantiveInterview: result.isSubstantiveInterview,
      reason: result.reason,
      summary: result.summary,
    };
  },
});

function buildPrompt(params: {
  title: string;
  channelName: string;
  description: string;
  transcriptText: string | null;
}): string {
  const { title, channelName, description, transcriptText } = params;

  return `You are screening YouTube videos for a daily digest about ETF fund managers.

A SUBSTANTIVE INTERVIEW means a real ETF fund manager, portfolio manager, or fund issuer discusses strategy, holdings, market views, or fund mechanics in their own words for a meaningful portion of the video. It is NOT a substantive interview if it is:
- A sponsor read or paid promotional segment
- A "new ETF launch" announcement clip with no real discussion
- A brief soundbite (under ~30 seconds) embedded in an anchor-led news segment
- A general market recap or news roundup with no fund manager present
- Pure marketing content for a product or service

Video title: ${title}
Channel: ${channelName}
Description: ${description || "(no description provided)"}

Transcript: ${
    transcriptText
      ? transcriptText
      : "(transcript unavailable — classify based on title and description only, and note the reduced confidence in your reason)"
  }

Classify this video. If it is a substantive interview, write a 3-5 sentence summary of what the fund manager actually said (their views, strategy, or insights — not just that they were interviewed). If it is not a substantive interview, the summary must be null.`;
}
