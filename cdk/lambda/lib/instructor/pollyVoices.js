const ENGINE_PREFERENCE = ["generative", "long-form", "neural", "standard"];
const VOICE_SAMPLE_TEXT = "Hello, I am here to talk about how I am feeling today.";

class VoiceInputError extends Error {}

// Loaded on first use so Lambdas that never call Polly do not pay for the SDK.
function pollyClient() {
  const polly = require("@aws-sdk/client-polly");
  return { polly, client: new polly.PollyClient({ region: process.env.AWS_REGION }) };
}

async function listPollyVoices() {
  const { polly, client } = pollyClient();
  const voices = [];
  let nextToken;
  do {
    const page = await client.send(new polly.DescribeVoicesCommand({ NextToken: nextToken }));
    voices.push(...(page.Voices || []));
    nextToken = page.NextToken;
  } while (nextToken);

  return voices
    .map((voice) => {
      const supportedEngines = voice.SupportedEngines || [];
      return {
        id: voice.Id,
        name: voice.Name,
        gender: voice.Gender,
        languageCode: voice.LanguageCode,
        languageName: voice.LanguageName,
        supportedEngines,
        preferredEngine: ENGINE_PREFERENCE.find((engine) => supportedEngines.includes(engine)),
      };
    })
    .sort((left, right) => {
      const rank = (voice) => {
        const index = ENGINE_PREFERENCE.indexOf(voice.preferredEngine);
        return index === -1 ? ENGINE_PREFERENCE.length : index;
      };
      return rank(left) - rank(right)
        || String(left.languageName).localeCompare(String(right.languageName))
        || String(left.name).localeCompare(String(right.name));
    });
}

async function streamToBuffer(stream) {
  if (!stream) throw new Error("Polly did not return audio data");
  if (typeof stream.transformToByteArray === "function") {
    return Buffer.from(await stream.transformToByteArray());
  }
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

// Returns base64 mp3 audio. Only voices Polly itself lists can be sampled.
async function synthesizeVoiceSample(voiceId) {
  if (typeof voiceId !== "string" || !voiceId.trim()) throw new VoiceInputError("voice_id is required");
  const voice = (await listPollyVoices()).find((item) => item.id === voiceId);
  if (!voice) throw new VoiceInputError("Selected voice is not available");

  const { polly, client } = pollyClient();
  const result = await client.send(new polly.SynthesizeSpeechCommand({
    Engine: voice.preferredEngine,
    OutputFormat: "mp3",
    Text: VOICE_SAMPLE_TEXT,
    TextType: "text",
    VoiceId: voice.id,
  }));
  return { audio: (await streamToBuffer(result.AudioStream)).toString("base64") };
}

module.exports = { VoiceInputError, listPollyVoices, synthesizeVoiceSample };
