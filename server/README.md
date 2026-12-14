# Máy chủ Thập Giới Triệu Hồn (Render + Neon)
WebSocket `/ws`: chat thế giới, ghép trận, lời mời, truyền hành động PvP; ghi kết quả và Elo vào Neon.
- Xác thực: token đăng nhập Supabase của người chơi (kiểm tra trực tiếp với Supabase).
- Chưa đặt `DATABASE_URL` thì lưu Elo trong bộ nhớ (mất khi khởi động lại).
- Kiểm thử: `npm install && npm test`.
