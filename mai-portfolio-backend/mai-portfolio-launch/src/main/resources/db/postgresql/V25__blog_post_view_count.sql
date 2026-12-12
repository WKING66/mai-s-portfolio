ALTER TABLE blog_post
    ADD COLUMN view_count BIGINT NOT NULL DEFAULT 0,
    ADD CONSTRAINT ck_blog_post_view_count_non_negative CHECK (view_count >= 0);

COMMENT ON COLUMN blog_post.view_count IS '公开文章累计浏览量，按账号或匿名连接 IP 去重后递增';
