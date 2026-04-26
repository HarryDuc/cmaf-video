import Docker from "dockerode";
import { config } from "dotenv";
import { prisma } from "@repo/database";
import { Worker } from "bullmq";
import IORedis from "ioredis";

config();
const docker = new Docker();
const imageName = "ffmpeg-aws:1.0";

const queueName = "Videos";

async function processVideo(url: string, videoID: string) {
  try {
    const AWS_REGION = process.env.AWS_REGION as string;
    const AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID as string;
    const AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY as string;
    const AWS_BUCKET_NAME = process.env.AWS_BUCKET_NAME as string;

    if (
      !AWS_REGION ||
      !AWS_ACCESS_KEY_ID ||
      !AWS_SECRET_ACCESS_KEY ||
      !AWS_BUCKET_NAME
    ) {
      throw new Error("ENV is not found!!");
    }

    // Update status to PROCESSING
    await prisma.video.update({
      where: { id: videoID },
      data: { status: "PROCESSING" },
    });

    const images = await docker.listImages();
    const imageExists = images.some((image) =>
      image.RepoTags?.includes(imageName)
    );

    if (!imageExists) {
      console.log(`Building image ${imageName}...`);
      const stream = await docker.buildImage(
        {
          context: __dirname,
          src: ["Dockerfile", "transcode.sh"],
        },
        { t: imageName }
      );

      await new Promise((resolve, reject) => {
        docker.modem.followProgress(stream, (err: any, res: any) =>
          err ? reject(err) : resolve(res)
        );
      });
      console.log(`Image ${imageName} built successfully`);
    }

    const container = await docker.createContainer({
      Image: imageName,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Env: [
        `VIDEO_URL=${url}`,
        `VIDEO_ID=${videoID}`,
        `AWS_REGION=${AWS_REGION}`,
        `AWS_ACCESS_KEY_ID=${AWS_ACCESS_KEY_ID}`,
        `AWS_SECRET_ACCESS_KEY=${AWS_SECRET_ACCESS_KEY}`,
        `AWS_BUCKET_NAME=${AWS_BUCKET_NAME}`,
      ],
      HostConfig: {
        AutoRemove: true,
      },
    });

    const stream = await container.attach({
      stream: true,
      stdout: true,
      stderr: true,
    });

    container.modem.demuxStream(stream, process.stdout, process.stderr);

    let playlistUrl = "";
    let completedUpdated = false;

    stream.on("data", async (chunk: Buffer) => {
      const log = chunk.toString();
      console.log("📥 Log:", log);

      // transcode.sh prints: `HLS  : https://{bucket}.s3.{region}.amazonaws.com/video/{id}/master.m3u8`
      const match = log.match(/HLS\s*:\s*(https?:\/\/[^\s]+\/master\.m3u8)/);
      if (match && !playlistUrl) {
        playlistUrl = match[1];
        console.log("🎯 Master Playlist URL Found:", playlistUrl);

        await prisma.video.update({
          where: { id: videoID },
          data: {
            shareableLink: playlistUrl,
            status: "COMPLETED",
            processedAt: new Date(),
          },
        });
        completedUpdated = true;
      }
    });

    console.log(`🚀 Starting container for video ${videoID}...`);
    await container.start();

    const waitResult = await container.wait();

    console.log("✅ Container completed.");

    // Fallback: if logs weren't parsed (or log format changes), still mark completed when container exits 0.
    if (!completedUpdated) {
      const exitCode = (waitResult as any)?.StatusCode;
      if (exitCode === 0) {
        const video = await prisma.video.findUnique({
          where: { id: videoID },
          select: { shareableLink: true },
        });
        await prisma.video.update({
          where: { id: videoID },
          data: {
            shareableLink: playlistUrl || video?.shareableLink || undefined,
            status: "COMPLETED",
            processedAt: new Date(),
          },
        });
      } else if (typeof exitCode === "number") {
        throw new Error(`Transcode container exited with code ${exitCode}`);
      }
    }
  } catch (err) {
    console.error("❌ Error in processVideo:", err);

    await prisma.video.update({
      where: { id: videoID },
      data: { status: "FAILED" },
    });
  }
}

const connection = new IORedis({
  host: "localhost",
  port: 6379,
  maxRetriesPerRequest: null,
});

const worker = new Worker(
  queueName,
  async (job) => {
    console.log(`Processing video job ${job.id}`);
    const data = job.data;
    await processVideo(data.rawVideoUrl, data.id)
  },
  { connection }
);

worker.on("completed", (job) => {
  console.log(`Job ${job.id} completed`);
});

worker.on("failed", (job, err) => {
  console.error(`Job ${job?.id} failed:`, err);
});
