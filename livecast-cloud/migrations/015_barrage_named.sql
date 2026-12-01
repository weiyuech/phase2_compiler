-- 弹幕回复是否称呼观众。此前「带称呼 / 不带称呼」只存在于功能测试，
-- 线上实时回复永远走不带称呼版本，两种提示词实际只有一种会被用到。
-- 默认带称呼：称呼版提示词是旧桌面软件的主路径，含昵称净化与兜底话术。
ALTER TABLE room_programs ADD COLUMN barrage_named boolean NOT NULL DEFAULT true;
INSERT INTO schema_migrations(version) VALUES('015_barrage_named');
