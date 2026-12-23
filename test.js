
import { Ytdl } from "@distube/ytdl-core";

const yt = new Ytdl();

const url = "https://www.youtube.com/watch?v=mbSp4gsKaU0";

// Prioritas codec audio
function codecPriority(f) {
  const mime = (f.mimeType || "").toLowerCase();

  if (mime.includes("opus")) return 3;
  if (mime.includes("mp4a")) return 2;
  if (mime.includes("aac")) return 2;

  return 1;
}

// Pilih audio terbaik
function bestAudio(formats) {
  return formats
    .filter(f => f.hasAudio && !f.hasVideo)
    .sort((a, b) =>
      codecPriority(b) - codecPriority(a) ||
      (b.audioBitrate || b.bitrate || 0) -
      (a.audioBitrate || a.bitrate || 0)
    )[0] || null;
}

// Pilih video terbaik
function bestVideo(formats) {
  return formats
    .filter(f => f.hasVideo && !f.hasAudio)
    .sort((a, b) =>
      (b.height || 0) - (a.height || 0) ||
      (b.fps || 0) - (a.fps || 0) ||
      (b.bitrate || 0) - (a.bitrate || 0)
    )[0] || null;
}

// Pilih audio + video terbaik
function bestAudioVideo(formats) {
  return formats
    .filter(f => f.hasVideo && f.hasAudio)
    .sort((a, b) =>
      (b.height || 0) - (a.height || 0) ||
      (b.fps || 0) - (a.fps || 0) ||
      (b.bitrate || 0) - (a.bitrate || 0)
    )[0] || null;
}

// Tampilkan hasil
function display(label, f) {
  console.log(`\n========== ${label} ==========`);

  if (!f) {
    console.log("Format tidak tersedia");
    return;
  }

  console.log({
    itag: f.itag,
    mimeType: f.mimeType,
    quality: f.qualityLabel || null,
    width: f.width || null,
    height: f.height || null,
    fps: f.fps || null,
    bitrate: f.bitrate || null,
    audioBitrate: f.audioBitrate || null,
    sampleRate: f.audioSampleRate || null,
    hasAudio: f.hasAudio,
    hasVideo: f.hasVideo,
    container: f.container || null,
    url: f.url || null
  });

  if (f.url) {
    console.log("\nDIRECT URL:");
    console.log(f.url);
  } else {
    console.log("\nDIRECT URL tidak tersedia");
  }
}

async function main() {
  try {
    console.log("Mengambil data YouTube...\n");

    const info = await yt.getInfo(url);
    const formats = info.formats;

    console.log("================================");
    console.log("VIDEO INFORMATION");
    console.log("================================");

    console.log("Title:", info.videoDetails.title);
    console.log("Channel:", info.videoDetails.author.name);
    console.log("Duration:", info.videoDetails.lengthSeconds);
    console.log("Views:", info.videoDetails.viewCount);

    // Seleksi otomatis
    const audio = bestAudio(formats);
    const video = bestVideo(formats);
    const audioVideo = bestAudioVideo(formats);

    // Hasil
    display("BEST AUDIO", audio);
    display("BEST VIDEO ONLY", video);
    display("BEST AUDIO + VIDEO", audioVideo);

    console.log("\n================================");
    console.log("SUMMARY");
    console.log("================================");

    console.log("Audio URL:", audio?.url || "N/A");
    console.log("Video URL:", video?.url || "N/A");
    console.log("Audio + Video URL:", audioVideo?.url || "N/A");

    console.log("\nTotal formats:", formats.length);

  } catch (error) {
    console.error("\nERROR:", error.message);
  }
}

main();
