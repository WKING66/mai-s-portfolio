package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.head;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.amai.portfolio.asset.api.AssetView;
import dev.amai.portfolio.asset.component.MediaPathFactory;
import dev.amai.portfolio.system.api.AuthConstants;
import dev.amai.portfolio.security.password.PasswordHasher;
import dev.amai.portfolio.system.enums.AccountStatus;
import dev.amai.portfolio.system.enums.AccountType;
import jakarta.servlet.http.Cookie;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.UUID;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.ContentDisposition;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import tools.jackson.databind.json.JsonMapper;

@SpringBootTest(properties = {
    "spring.datasource.druid.url=${BLOG_TEST_JDBC_URL}",
    "spring.datasource.druid.username=${BLOG_TEST_JDBC_USERNAME:postgres}",
    "spring.datasource.druid.password=${BLOG_TEST_JDBC_PASSWORD:}",
    "spring.datasource.druid.initial-size=0",
    "spring.flyway.enabled=true",
    "portfolio.bootstrap.enabled=false",
    "portfolio.api-log.max-payload-length=2048",
    "portfolio.api-log.additional-sensitive-fields[0]=content",
    "portfolio.site-origin=https://example.test",
    "portfolio.media.storage=local",
    "portfolio.security.allowed-origins=https://example.test",
    "site-guide.ai-server-token=local-media-integration-only"
})
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnabledIfEnvironmentVariable(named = "BLOG_TEST_JDBC_URL",
        matches = "jdbc:postgresql://127\\.0\\.0\\.1:[0-9]+/blog_document_test(?:_[a-z0-9_]+)?")
class MediaProxyPostgresTest extends AuthKeyTestSupport {
    private static final String PASSWORD = "local-media-test-password";
    private static final String PUBLIC_CACHE = "public, max-age=604800, immutable";
    @TempDir static Path localMedia;

    @Autowired MockMvc mvc;
    @Autowired JsonMapper json;
    @Autowired JdbcTemplate jdbc;
    @Autowired PasswordHasher passwords;
    @Autowired MediaPathFactory paths;

    @DynamicPropertySource
    static void storage(DynamicPropertyRegistry registry) {
        registry.add("portfolio.media.local-directory", () -> localMedia.toString());
    }

    @Test
    void accountAvatarRemainsPrivateAndConditionalRequestsRequireTheUploaderOrOwner() throws Exception {
        Session uploader = account(AccountType.NORMAL);
        Session other = account(AccountType.NORMAL);
        Session owner = account(AccountType.OWNER);
        var avatar = upload(uploader, "AVATAR", "头像.png", "image/png", png());
        mvc.perform(put("/api/v1/account/avatar").cookie(uploader.cookie())
                        .header(AuthConstants.CSRF_HEADER_NAME, uploader.csrf())
                        .contentType("application/json").content("{\"assetId\":" + avatar.id() + "}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.avatarUrl").value(avatar.path()))
                .andExpect(jsonPath("$.data.avatarExpiresAt").doesNotExist());

        String publicPath = paths.path(avatar.id(), AssetView.PUBLIC);
        publicMiss(publicPath);
        var bytes = mvc.perform(get(avatar.path()).cookie(uploader.cookie()).header("Range", "bytes=0-1"))
                .andExpect(status().isOk()).andExpect(header().string("Accept-Ranges", "none"))
                .andExpect(header().string("Cache-Control", "private, max-age=86400"))
                .andExpect(header().string("Content-Type", "image/png"))
                .andReturn().getResponse();
        assertThat(ImageIO.read(new java.io.ByteArrayInputStream(bytes.getContentAsByteArray())).getWidth())
                .isEqualTo(2);
        String etag = bytes.getHeader("ETag");
        assertThat(etag).isNotBlank();
        mvc.perform(head(avatar.path()).cookie(owner.cookie()))
                .andExpect(status().isOk()).andExpect(header().longValue("Content-Length", bytes.getContentLength()))
                .andExpect(content().string(""));
        mvc.perform(get(avatar.path()).cookie(uploader.cookie()).header("If-None-Match", etag))
                .andExpect(status().isNotModified()).andExpect(header().string("ETag", etag))
                .andExpect(content().string(""));
        mvc.perform(get(avatar.path()).cookie(other.cookie()).header("If-None-Match", etag))
                .andExpect(status().isForbidden()).andExpect(header().doesNotExist("ETag"));
        mvc.perform(get(avatar.path()).header("If-None-Match", etag))
                .andExpect(status().isUnauthorized()).andExpect(header().doesNotExist("ETag"));
    }

    @Test
    void formalSlotsSharedReferencesAndVisibilityControlPublicMedia() throws Exception {
        Session owner = account(AccountType.OWNER);
        byte[] data = "下载正文".getBytes(StandardCharsets.UTF_8);
        var formal = upload(owner, "ATTACHMENT", "项目 附件+1.txt", "text/plain", data);
        var draft = upload(owner, "ATTACHMENT", "草稿.txt", "text/plain", data);
        var unbound = upload(owner, "ATTACHMENT", "未绑定.txt", "text/plain", data);
        long doc = document(owner.id(), 1);
        long second = document(owner.id(), 1);
        reference(slot(doc, owner.id(), 1), formal.id());
        reference(slot(doc, owner.id(), 0), draft.id());
        reference(slot(second, owner.id(), 1), formal.id());

        var path = paths.path(formal.id(), AssetView.PUBLIC);
        var response = mvc.perform(get(path).cookie(owner.cookie()).header("Range", "bytes=0-1"))
                .andExpect(status().isOk()).andExpect(content().bytes(data))
                .andExpect(header().doesNotExist("Set-Cookie"))
                .andExpect(header().string("Cache-Control", PUBLIC_CACHE))
                .andExpect(header().string("X-Accel-Expires", "2592000"))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andReturn().getResponse();
        var disposition = ContentDisposition.parse(response.getHeader("Content-Disposition"));
        assertThat(disposition.isAttachment()).isTrue();
        assertThat(disposition.getFilename()).isEqualTo("项目 附件+1.txt");
        mvc.perform(head(path)).andExpect(status().isOk())
                .andExpect(header().longValue("Content-Length", data.length)).andExpect(content().string(""));
        publicMiss(paths.path(draft.id(), AssetView.PUBLIC));
        publicMiss(paths.path(unbound.id(), AssetView.PUBLIC));
        publicMiss(path.substring(0, path.length() - 1) + (path.endsWith("0") ? "1" : "0"));
        publicMiss(path + "/extra");
        publicMiss(path.replace("/" + formal.id() + "/", "/0" + formal.id() + "/"));
        publicMiss("/api/v1/media/public/9223372036854775808/00000000000000000000000000000000");

        jdbc.update("UPDATE document SET visibility_level = 2 WHERE id = ?", doc);
        mvc.perform(get(path)).andExpect(status().isOk()).andExpect(content().bytes(data));
        jdbc.update("UPDATE document SET visibility_level = 3 WHERE id = ?", second);
        publicMiss(path);
        jdbc.update("UPDATE document SET visibility_level = 1, publish_status = 2 WHERE id = ?", doc);
        publicMiss(path);
    }

    @Test
    void siteProfileRevalidatesCurrentJsonAndAvatarBindingPublishesOnlyImageAssets() throws Exception {
        Session reader = account(AccountType.NORMAL);
        var avatar = upload(reader, "AVATAR", "头像.png", "image/png", png());
        jdbc.update("""
                INSERT INTO site_config(display_name, headline, intro, updated_at)
                VALUES ('媒体测试', '测试', '测试', now()) ON CONFLICT DO NOTHING
                """);
        jdbc.update("UPDATE site_config SET avatar_media_id = ?", avatar.id());
        String path = paths.path(avatar.id(), AssetView.PUBLIC);
        var first = mvc.perform(get("/api/v1/profile"))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "public, no-cache"))
                .andExpect(jsonPath("$.data.avatarUrl").value(path)).andReturn().getResponse();
        String etag = first.getHeader("ETag");
        assertThat(etag).startsWith("W/\"");
        mvc.perform(get("/api/v1/profile").header("If-None-Match", etag))
                .andExpect(status().isNotModified()).andExpect(header().string("ETag", etag))
                .andExpect(header().string("Cache-Control", "public, no-cache"))
                .andExpect(content().string(""));
        mvc.perform(get(path)).andExpect(status().isOk()).andExpect(header().string("Content-Type", "image/png"));
        jdbc.update("UPDATE site_config SET avatar_media_id = NULL");
        mvc.perform(get("/api/v1/profile").header("If-None-Match", etag)).andExpect(status().isOk());
        publicMiss(path);
    }

    @Test
    void publishedProjectCoverAndManageListUseDistinctPathsAndCachePolicy() throws Exception {
        Session owner = account(AccountType.OWNER);
        var image = upload(owner, "IMAGE", "cover.png", "image/png", png());
        long project = jdbc.queryForObject("""
                INSERT INTO project(slug, title, summary, status, is_featured, sort_order, version, published_at,
                                    created_at, updated_at)
                VALUES (?, 'Project', 'Summary', 1, 0, 0, 0, now(), now(), now()) RETURNING id
                """, Long.class, "media-" + UUID.randomUUID());
        jdbc.update("INSERT INTO project_media(project_id, media_id, role, sort_order) VALUES (?, ?, 1, 0)",
                project, image.id());

        String publicPath = paths.path(image.id(), AssetView.PUBLIC);
        String etag = mvc.perform(get("/api/v1/projects").param("keyword", "Project"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.items[0].cover.url").value(publicPath))
                .andReturn().getResponse().getHeader("ETag");
        assertThat(etag).startsWith("W/\"");
        mvc.perform(get("/api/v1/projects").param("keyword", "Project").header("If-None-Match", etag))
                .andExpect(status().isNotModified());
        mvc.perform(get("/api/v1/projects").param("keyword", "Project").param("view", "MANAGE")
                        .cookie(owner.cookie()).header("If-None-Match", etag))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.items[0].cover.url").value(image.path()))
                .andExpect(header().doesNotExist("ETag")).andExpect(header().string("Cache-Control", "no-store"));
        mvc.perform(get(publicPath)).andExpect(status().isOk());
        jdbc.update("UPDATE project SET status = 0 WHERE id = ?", project);
        publicMiss(publicPath);
        mvc.perform(get("/api/v1/projects").param("keyword", "Project").header("If-None-Match", etag))
                .andExpect(status().isOk());
    }

    private void publicMiss(String path) throws Exception {
        mvc.perform(get(path)).andExpect(status().isNotFound()).andExpect(content().string(""))
                .andExpect(header().string("X-Accel-Expires", "10"))
                .andExpect(header().string("Cache-Control", "public, max-age=0, must-revalidate"));
    }

    private Upload upload(Session session, String usage, String name, String mime, byte[] data) throws Exception {
        var result = mvc.perform(multipart("/api/v1/assets")
                        .file(new MockMultipartFile("file", name, mime, data)).param("usage", usage)
                        .cookie(session.cookie()).header(AuthConstants.CSRF_HEADER_NAME, session.csrf()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.expiresAt").doesNotExist())
                .andReturn().getResponse();
        var view = json.readTree(result.getContentAsByteArray()).path("data");
        return new Upload(view.path("id").asLong(), view.path("resourceUrl").asText());
    }

    private Session account(AccountType type) throws Exception {
        String username = "media-" + UUID.randomUUID().toString().substring(0, 12);
        long id = jdbc.queryForObject("""
                INSERT INTO user_account(username, password_hash, type, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, now(), now()) RETURNING id
                """, Long.class, username, passwords.encode(PASSWORD), type.code(), AccountStatus.ENABLED.code());
        var result = mvc.perform(post(AuthConstants.AUTH_SESSION_PATH)
                        .with(LoginTestClient.newClientAddress()).header("Origin", "https://example.test")
                        .contentType("application/json")
                        .content(LoginTestClient.encryptedLoginBody(json, username, PASSWORD)))
                .andExpect(status().isOk()).andReturn().getResponse();
        return new Session(id, result.getCookie(AuthConstants.SESSION_COOKIE_NAME),
                json.readTree(result.getContentAsByteArray()).at("/data/csrfToken").asText());
    }

    private long document(long owner, int visibility) {
        return jdbc.queryForObject("""
                INSERT INTO document(owner_id, origin_type, revision, publish_status, visibility_level, created_at, updated_at)
                VALUES (?, 0, 1, 1, ?, now(), now()) RETURNING id
                """, Long.class, owner, visibility);
    }

    private long slot(long document, long owner, int stage) {
        return jdbc.queryForObject("""
                INSERT INTO document_content(document_id, stage, content, reading_time_minutes, updated_by, created_at, updated_at)
                VALUES (?, ?, 'media', 1, ?, now(), now()) RETURNING id
                """, Long.class, document, stage, owner);
    }

    private void reference(long content, long asset) {
        jdbc.update("""
                INSERT INTO document_resource(content_id, asset_id, resource_key, resource_type, source_kind, status, sort_order)
                VALUES (?, ?, 'file', 1, 0, 0, 0)
                """, content, asset);
    }

    private byte[] png() throws Exception {
        var output = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(2, 2, BufferedImage.TYPE_INT_RGB), "png", output);
        return output.toByteArray();
    }

    private record Session(long id, Cookie cookie, String csrf) {}
    private record Upload(long id, String path) {}
}
