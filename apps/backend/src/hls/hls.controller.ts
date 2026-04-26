import { Controller, Get, Res, Query } from '@nestjs/common';
import type { Response } from 'express';
import { S3, GetObjectCommand } from '@aws-sdk/client-s3';

@Controller('hls')
export class HlsController {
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

  @Get('proxy')
  async proxyHls(@Query('key') key: string, @Res() res: Response) {
    try {
      const bucketName = process.env.AWS_BUCKET_NAME;

      // Get object from S3
      const command = new GetObjectCommand({
        Bucket: bucketName,
        Key: key,
      });

      const response = await this.client.send(command);

      // Set appropriate content type
      const contentType = key.endsWith('.m3u8')
        ? 'application/x-mpegURL'
        : key.endsWith('.ts')
        ? 'video/MP2T'
        : key.endsWith('.m4s')
        ? 'video/iso.segment'
        : key.endsWith('.mp4')
        ? 'video/mp4'
        : 'application/octet-stream';

      res.setHeader('Content-Type', contentType);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=3600');

      // If it's a playlist, rewrite URLs to use proxy
      if (key.endsWith('.m3u8') && response.Body) {
        const bodyString = await response.Body.transformToString();
        const basePath = key.substring(0, key.lastIndexOf('/') + 1);
        const backendUrl = process.env.BACKEND_URL || 'http://localhost:3000';

        const toProxyUrl = (path: string) =>
          `${backendUrl}/api/v1/hls/proxy?key=${encodeURIComponent(basePath + path)}`;

        // Rewrite relative URLs to use proxy
        let rewrittenBody = bodyString.replace(
          /^([^#\n][^\n]*\.(?:m3u8|ts|m4s|mp4))$/gm,
          (match) => {
            if (/^[a-z]+:\/\//i.test(match) || match.startsWith('/')) {
              return match;
            }
            return toProxyUrl(match);
          }
        );

        // Rewrite URI attributes in HLS tags, e.g. #EXT-X-MAP:URI="init.mp4"
        rewrittenBody = rewrittenBody.replace(
          /URI="([^"]+)"/g,
          (_full, value: string) => {
            if (!value || /^[a-z]+:\/\//i.test(value) || value.startsWith('/')) {
              return `URI="${value}"`;
            }
            return `URI="${toProxyUrl(value)}"`;
          }
        );

        return res.send(rewrittenBody);
      }

      // For .ts segments, stream directly
      if (response.Body) {
        const stream = response.Body as any;
        stream.pipe(res);
      }
    } catch (error) {
      console.error('Error proxying HLS:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to proxy HLS content',
      });
    }
  }
}
