# 競馬予想365｜中央競馬（JRA-MOBILE-APP-PUBLIC-V1）

中央競馬（JRA）専用・個人研究用の仮想購入PWA（アプリ本体のみ）。地方競馬版（nar-mobile-app-public-v1）とは独立したリポジトリ・URL・保存キー（`jra365_*`）・Service Workerキャッシュ（`jra-mobile-shell-*`）を使います。

- **このリポジトリにはデータを一切置きません**（出馬表・オッズ・予想・買い目・収支・モデル・認証情報なし）。
- データは非公開リポジトリ `jra-daily-private-feed` から、端末ごとに入力する **Fine-grained token（対象リポジトリ1つ・Contents: Read-only）** で読み取ります。トークンは端末ブラウザ内にのみ保存。
- 実馬券購入・即PAT・自動投票の機能はありません。
