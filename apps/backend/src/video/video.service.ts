import { Injectable } from '@nestjs/common';
import { prisma } from '@repo/database';
import { S3, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { v4 as uuidv4 } from 'uuid';
import { uploadVideoDto } from '@repo/types';
import { enqueueVideo } from '@repo/queue';

@Injectable()
export class VideoService {
  private client: S3;

  constructor() {
    this.client = new S3({
      region: process.env.AWS_REGION,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    });
  }

  async uploadVideo({ file, userId, name, description }: uploadVideoDto) {
    try {
      const videoId = uuidv4();
      const sanitizedFilename = file.originalname
        .replace(/[^\w\d\-_.]/g, '')
        .replace(/\s+/g, '-')
        .toLowerCase();

      const bucketName = process.env.AWS_BUCKET_NAME;
      const awsRegion = process.env.AWS_REGION;

      const fileExt =
        (sanitizedFilename.includes('.') ? sanitizedFilename.split('.').pop() : '') ||
        'mp4';
      const sourceKey = `video/${videoId}/source.${fileExt}`;

      await this.client.putObject({
        Bucket: bucketName,
        Key: sourceKey,
        Body: file.buffer,
        ContentType: file.mimetype,
      });

      const video = await prisma.video.create({
        data: {
          id: videoId,
          name: name || file.originalname,
          description: description ?? name,
          rawVideoUrl: `https://${bucketName}.s3.${awsRegion}.amazonaws.com/${sourceKey}`,
          status: 'UPLOADED',
          userId,
          // Deterministic per-video output prefix (unique + matches transcoder upload path)
          shareableLink: `https://${bucketName}.s3.${awsRegion}.amazonaws.com/video/${videoId}/master.m3u8`,
        },
      });

      await enqueueVideo({ key: video.id, message: video });

      return {
        id: video.id,
        shareableLink: video.shareableLink,
        status: video.status,
      };
    } catch (error) {
      console.error('Error uploading video:', error);
      throw new Error('Failed to upload video');
    }
  }

  async getVideos(userId: string) {
    try {
      const videos = await prisma.video.findMany({
        where: {
          userId,
        },
      });

      const bucketName = process.env.AWS_BUCKET_NAME;
      const backendUrl = process.env.BACKEND_URL || 'http://localhost:3000';

      const videosWithPresignedUrls = await Promise.all(
        videos.map(async (video) => {
          let presignedUrl = null;
          let hlsPresignedUrl = null;

          // Generate presigned URL for raw MP4
          if (video.rawVideoUrl) {
            const fileKey = video.rawVideoUrl.split('/').pop();
            const command = new GetObjectCommand({
              Bucket: bucketName,
              Key: fileKey,
            });
            presignedUrl = await getSignedUrl(this.client, command, {
              expiresIn: 3600,
            });
          }

          // Generate proxy URL for HLS master playlist
          if (video.shareableLink && video.shareableLink.includes('.m3u8')) {
            const hlsKey = video.shareableLink
              .split('.amazonaws.com/')[1];
            hlsPresignedUrl = `${backendUrl}/api/v1/hls/proxy?key=${encodeURIComponent(hlsKey)}`;
          }

          return {
            ...video,
            presignedUrl,
            hlsPresignedUrl,
          };
        })
      );

      return videosWithPresignedUrls;
    } catch (error) {
      console.error('Error fetching videos:', error);
      throw new Error('Failed to fetch videos');
    }
  }
}
