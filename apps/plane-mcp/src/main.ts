import { runProcess } from '@alxwlw/plane-kit/service';

import { startService } from './index.ts';

void runProcess(() => startService(process.env));
