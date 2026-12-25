import express from 'express';
import { runWatcher } from './watcher-core';
import { adapters } from './adapters';
import { httpStatusFor, logEntryFor, logEntryForException, requestIdFrom, responseBodyFor, writeLog } from './run-outcome';

const app = express();
const port = process.env.PORT || 8080;

// Cloud Schedulerから媒体ごとに `POST /run/:media` を数分〜十数分おきに叩く想定。
app.post('/run/:media', async (req, res) => {
  const adapter = adapters[req.params.media];
  if (!adapter) {
    res.status(404).json({ error: `未知の媒体: ${req.params.media}` });
    return;
  }

  const requestId = requestIdFrom(req.header('x-cloud-trace-context'));
  try {
    const result = await runWatcher(adapter, { headless: true });
    // 媒体側の失敗（セッション切れ・storageState 無し・取得エラー）も 5xx で返す。
    // Cloud Run の 5xx の監視と Scheduler の実行結果で気づけるようにするため（run-outcome.ts）。
    writeLog(logEntryFor(adapter.slug, result, requestId));
    // 応答の本文には応募者の一覧を入れない（個人情報。件数と状態だけ返す）
    res.status(httpStatusFor(result.status)).json(responseBodyFor(result));
  } catch (err) {
    writeLog(logEntryForException(adapter.slug, err, requestId));
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/health', (_req, res) => res.status(200).send('ok'));

app.listen(port, () => {
  console.log(`rpa-worker listening on port ${port}`);
});
