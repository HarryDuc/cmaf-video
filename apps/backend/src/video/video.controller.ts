import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { VideoService } from './video.service';
import type { CreateVideoDto } from '@repo/types';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response, Request as ExpressRequest } from 'express';
import { Multer } from 'multer';

@Controller('video')
export class VideoController {
  constructor(private readonly videoService: VideoService) {}

  @Post()
  // @UseInterceptors(JwtGuard)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: 1024 * 1024 * 1000,
        files: 1,
      },
    }),
  )
  async uploadVideo(
    @UploadedFile() file: Express.Multer.File,
    @Body() createVideoDto: CreateVideoDto,
    @Res() res: Response,
  ) {
    try {
      const video = await this.videoService.uploadVideo({
        file,
        userId: '12928549-a556-4132-a53e-8d72535b8b54',
        name: createVideoDto.name,
        description: createVideoDto.description,
      });
      if (!video) {
        return res.status(400).json({
          success: false,
          data: null,
          message: 'Video Not Found!',
        });
      }

      return res.status(200).json({
        success: true,
        data: video,
        message: 'Video Uploaded Successfully!',
      });
    } catch (e) {
      return res.status(400).json({
        success: false,
        data: e,
        message: 'Video Not Found!',
      });
    }
  }

  @Get('/get-videos')
  async getVideos(@Res() res: Response, @Req() req: ExpressRequest) {
    try {
      const videos = await this.videoService.getVideos('12928549-a556-4132-a53e-8d72535b8b54');
      return res.status(200).json({
        success: true,
        data: videos,
        message: 'Videos Fetched Successfully!',
      });
    } catch (e) {
      return res.status(400).json({
        success: false,
        data: e,
        message: 'Videos Not Found!',
      });
    }
  }
}
