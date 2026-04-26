import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { ConfigModule } from '@nestjs/config';
import { VideoModule } from './video/video.module';
import { HlsModule } from './hls/hls.module';
import { DashModule } from './dash/dash.module';

@Module({
  imports: [
    AuthModule,
    ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env' }),
    VideoModule,
    HlsModule,
    DashModule,
  ],
})
export class AppModule {}
