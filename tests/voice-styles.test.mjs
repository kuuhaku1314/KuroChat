import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { openAIVoices, preferredVoice, speechByteLimit, voiceBelongsTo } from "@kuroneko/protocol/voice";

test("each saved voice style resolves to an allowed voice and has an offline sample for both suppliers", () => {
  const google = ["Sulafat", "Kore", "Achird", "Puck"];
  for (const [i, style] of openAIVoices.entries()) {
    for (const provider of ["openai", "gemini"]) {
      const tone = preferredVoice(provider, style);
      assert.equal(tone, provider === "openai" ? style : google[i]);
      assert.equal(voiceBelongsTo(tone, provider), true);
      const file = provider === "openai" ? style + ".mp3" : "gemini/" + tone + ".wav";
      const bytes = readFileSync(new URL("../apps/mobile/public/voice-previews/" + file, import.meta.url));
      assert.ok(bytes.length > 0 && bytes.length < speechByteLimit(provider === "openai" ? "audio/mpeg" : "audio/wav"));
      if (provider === "gemini") {
        assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
        assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
      }
    }
  }
});
