import { Controller, Get, Res, Req } from '@nestjs/common';
import type { Request, Response } from 'express';
import { S3, GetObjectCommand } from '@aws-sdk/client-s3';

@Controller('dash')
export class DashController {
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

  @Get('proxy/*')
  async proxyDash(@Req() req: Request, @Res() res: Response) {
    try {
      const bucketName = process.env.AWS_BUCKET_NAME;
      const backendUrl = process.env.BACKEND_URL || 'http://localhost:3000';

      // Express wildcard param for `proxy/*` lands at params[0]
      const key = (req.params as any)?.[0] as string | undefined;
      if (!key) {
        return res.status(400).json({ success: false, message: 'Missing key' });
      }

      const command = new GetObjectCommand({
        Bucket: bucketName,
        Key: key,
      });

      const response = await this.client.send(command);

      const contentType = key.endsWith('.mpd')
        ? 'application/dash+xml'
        : key.endsWith('.m4s')
        ? 'video/iso.segment'
        : key.endsWith('.mp4')
        ? 'video/mp4'
        : key.endsWith('.webvtt') || key.endsWith('.vtt')
        ? 'text/vtt'
        : 'application/octet-stream';

      res.setHeader('Content-Type', contentType);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=3600');

      // Rewrite MPD to point all relative refs through this proxy.
      if (key.endsWith('.mpd') && response.Body) {
        const mpd = await response.Body.transformToString();
        const basePath = key.substring(0, key.lastIndexOf('/') + 1);

        const toProxyUrl = (rel: string) =>
          `${backendUrl}/api/v1/dash/proxy/${basePath}${rel}`;

        // Rewrite <BaseURL>relative</BaseURL>
        let rewritten = mpd.replace(
          /<BaseURL>([^<]+)<\/BaseURL>/g,
          (_m, url: string) => {
            const trimmed = String(url).trim();
            if (!trimmed || /^[a-z]+:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
              return `<BaseURL>${trimmed}</BaseURL>`;
            }
            return `<BaseURL>${toProxyUrl(trimmed)}</BaseURL>`;
          }
        );

        // Rewrite common URL-bearing attributes (SegmentTemplate etc.)
        rewritten = rewritten.replace(
          /\b(media|initialization|sourceURL|href|xlink:href)="([^"]+)"/g,
          (_m, attr: string, url: string) => {
            const trimmed = String(url).trim();
            if (!trimmed || /^[a-z]+:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
              return `${attr}="${trimmed}"`;
            }
            return `${attr}="${toProxyUrl(trimmed)}"`;
          }
        );

        return res.send(rewritten);
      }

      if (response.Body) {
        const stream = response.Body as any;
        return stream.pipe(res);
      }
    } catch (error) {
      console.error('Error proxying DASH:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to proxy DASH content',
      });
    }
  }
}

