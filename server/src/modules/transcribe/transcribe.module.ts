import { Module } from '@nestjs/common';
import { InfoModule } from '../info/info.module';
import { YtdlpModule } from '../ytdlp/ytdlp.module';
import { TranscribeController } from './transcribe.controller';
import { TranscribeService } from './transcribe.service';

@Module({
  imports: [YtdlpModule, InfoModule],
  controllers: [TranscribeController],
  providers: [TranscribeService],
})
export class TranscribeModule {}
