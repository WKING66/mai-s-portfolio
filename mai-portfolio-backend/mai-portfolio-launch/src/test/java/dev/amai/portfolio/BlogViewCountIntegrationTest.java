package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.hamcrest.Matchers.nullValue;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.dev33.satoken.stp.StpUtil;
import dev.amai.portfolio.blog.entity.request.BlogContentRequest;
import dev.amai.portfolio.blog.entity.request.BlogPropertiesRequest;
import dev.amai.portfolio.blog.entity.request.BlogRequest;
import dev.amai.portfolio.blog.entity.request.BlogRevisionRequest;
import dev.amai.portfolio.blog.entity.vo.BlogVo;
import dev.amai.portfolio.document.enums.ImportTaskStatus;
import dev.amai.portfolio.redis.define.cache.RedisKeys;
import dev.amai.portfolio.security.password.PasswordHasher;
import dev.amai.portfolio.system.api.AuthConstants;
import dev.amai.portfolio.system.enums.AccountStatus;
import dev.amai.portfolio.system.enums.AccountType;
import jakarta.servlet.http.Cookie;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.sql.DriverManager;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import javax.imageio.ImageIO;
import javax.sql.DataSource;
import org.flywaydb.core.Flyway;
import org.flywaydb.core.api.configuration.FluentConfiguration;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.redisson.api.RBucket;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.connection.RedisServerCommands;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.scheduling.annotation.ScheduledAnnotationBeanPostProcessor;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import tools.jackson.databind.json.JsonMapper;

/** 使用独占的回环 PostgreSQL 测试库和 Redis 实例，走实际 MVC、Flyway、MyBatis 与 Sa-Token。 */
@SpringBootTest(properties = {
    "spring.autoconfigure.exclude=",
    "portfolio.test.in-memory-redis=false",
    "portfolio.bootstrap.enabled=true",
    "portfolio.bootstrap.initial-password=local-blog-view-test-password",
    "portfolio.security.require-https=true",
    "portfolio.media.storage=local",
    "site-guide.ai-server-token=local-blog-view-integration-only",
    "site-guide.ai-base-url=http://127.0.0.1:1"
})
@AutoConfigureMockMvc
@ActiveProfiles("dev")
@DirtiesContext
@EnabledIfEnvironmentVariable(named = "BLOG_VIEW_TEST_JDBC_URL",
        matches = "jdbc:postgresql://127\\.0\\.0\\.1:[0-9]+/blog_document_test_view(?:_[a-z0-9_]+)?")
@EnabledIfEnvironmentVariable(named = "BLOG_VIEW_TEST_REDIS_PORT", matches = "[0-9]+")
@EnabledIfEnvironmentVariable(named = "BLOG_VIEW_TEST_REDIS_PASSWORD", matches = ".+")
class BlogViewCountIntegrationTest extends AuthKeyTestSupport {
    private static final String BLOGS = "/api/v1/blogs";
    private static final String ARTICLE = BLOGS + "/by-slug/{slug}";
    private static final String PREFIX = "mai-portfolio:blog-view-test:" + UUID.randomUUID();
    private static final String INTERRUPTED_REQUEST = UUID.randomUUID().toString();
    private static final String SUCCEEDED_REQUEST = UUID.randomUUID().toString();
    private static final String VISITOR_IP = "2001:db8::1";
    private static final String PASSWORD = "local-blog-view-test-password";
    private static SaTokenTestState previousSaTokenState;

    @Autowired private MockMvc mvc;
    @Autowired private JdbcTemplate jdbc;
    @Autowired private DataSource dataSource;
    @Autowired private JsonMapper json;
    @Autowired private RedissonClient redis;
    @Autowired private RedisConnectionFactory redisConnectionFactory;
    @Autowired private RedisKeys redisKeys;
    @Autowired private PasswordHasher passwordHasher;

    @DynamicPropertySource
    static void isolatedDependencies(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.druid.url", () -> System.getenv("BLOG_VIEW_TEST_JDBC_URL"));
        registry.add("spring.datasource.druid.username", () -> "postgres");
        registry.add("spring.datasource.druid.password", () -> System.getenv("BLOG_VIEW_TEST_JDBC_PASSWORD"));
        registry.add("spring.data.redis.host", () -> "127.0.0.1");
        registry.add("spring.data.redis.port", () -> System.getenv("BLOG_VIEW_TEST_REDIS_PORT"));
        registry.add("spring.data.redis.password", () -> System.getenv("BLOG_VIEW_TEST_REDIS_PASSWORD"));
        registry.add("portfolio.redis.key-prefix", () -> PREFIX);
    }

    @BeforeAll
    static void prepareBeforeStartup() throws Exception {
        previousSaTokenState = SaTokenTestState.capture();
        String url = System.getenv("BLOG_VIEW_TEST_JDBC_URL");
        String password = System.getenv("BLOG_VIEW_TEST_JDBC_PASSWORD");
        // 先用正式迁移创建表和历史记录，再让 Spring 启动，验证扫尾的生命周期绑定。
        Flyway.configure().dataSource(url, "postgres", password).locations("classpath:db/postgresql")
                .load().migrate();
        try (var connection = DriverManager.getConnection(url, "postgres", password);
                var statement = connection.prepareStatement("""
                        INSERT INTO document_import_task
                            (request_id, status, source_format, issues_json, created_at, updated_at, finished_at)
                        VALUES (?, ?, 0, NULL, now(), now(), NULL),
                               (?, ?, 0, '[]'::jsonb, now(), now(), TIMESTAMP '2025-01-02 03:04:05')
                        """)) {
            statement.setString(1, INTERRUPTED_REQUEST);
            statement.setInt(2, ImportTaskStatus.PROCESSING.code());
            statement.setString(3, SUCCEEDED_REQUEST);
            statement.setInt(4, ImportTaskStatus.SUCCEEDED.code());
            statement.executeUpdate();
        }
    }

    @Test
    void startupInterruptsOnlyUnfinishedImports() {
        assertThat(jdbc.queryForMap("""
                SELECT status::integer AS status, issues_json->>'code' AS code, issues_json->>'message' AS reason,
                       finished_at IS NOT NULL AS finished
                FROM document_import_task WHERE request_id = ?
                """, INTERRUPTED_REQUEST))
                .containsEntry("status", ImportTaskStatus.INTERRUPTED.code())
                .containsEntry("code", "IMPORT_INTERRUPTED")
                .containsEntry("reason", "服务重启导致同步导入中断，请检查导入记录后重新提交")
                .containsEntry("finished", true);
        assertThat(jdbc.queryForMap("""
                SELECT status::integer AS status, issues_json::text AS issues,
                       finished_at = TIMESTAMP '2025-01-02 03:04:05' AS original_finish
                FROM document_import_task WHERE request_id = ?
                """, SUCCEEDED_REQUEST))
                .containsEntry("status", ImportTaskStatus.SUCCEEDED.code())
                .containsEntry("issues", "[]")
                .containsEntry("original_finish", true);
    }

    @Test
    void avatarQuotaFollowsTheAccountAndLeavesOwnerArticleUploadsAvailable() throws Exception {
        Session reader = createReader();
        Session secondReader = createReader();
        Session owner = login("owner");
        ByteArrayOutputStream png = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(2, 2, BufferedImage.TYPE_INT_RGB), "png", png);
        var file = new MockMultipartFile("file", "fixture.png", "image/png", png.toByteArray());

        for (int attempt = 0; attempt < 5; attempt++) {
            upload(reader, file, "AVATAR").andExpect(status().isOk());
        }
        upload(reader, file, "AVATAR").andExpect(status().isTooManyRequests())
                .andExpect(jsonPath("$.code").value("RATE_LIMITED"));
        upload(secondReader, file, "AVATAR").andExpect(status().isOk());
        upload(reader, file, "IMAGE").andExpect(status().isForbidden());
        for (int attempt = 0; attempt < 6; attempt++) {
            upload(owner, file, "IMAGE").andExpect(status().isOk());
            upload(owner, file, "ATTACHMENT").andExpect(status().isOk());
        }
    }

    private ResultActions upload(Session session, MockMultipartFile file, String usage) throws Exception {
        return mvc.perform(multipart("/api/v1/assets").file(file).param("usage", usage).secure(true)
                .cookie(session.cookie()).header(AuthConstants.CSRF_HEADER_NAME, session.csrf()));
    }

    @AfterAll
    static void releaseFixtures(@Autowired RedissonClient redis,
            @Autowired ScheduledAnnotationBeanPostProcessor scheduledTasks) {
        scheduledTasks.getScheduledTasks().forEach(task -> task.cancel(false));
        try {
            redis.getKeys().deleteByPattern(PREFIX + ":*");
        } finally {
            previousSaTokenState.close();
        }
    }

    @Test
    void upgradesExistingV24BlogPostsWithNonNegativeDefault() {
        String schema = "blog_view_upgrade_" + UUID.randomUUID().toString().replace("-", "");
        FluentConfiguration migration = Flyway.configure().dataSource(dataSource).defaultSchema(schema)
                .locations("classpath:db/postgresql");
        try {
            migration.target("24").load().migrate();
            jdbc.update("""
                    INSERT INTO %s.blog_post (document_id, slug, allow_visitor_download, created_at, updated_at)
                    VALUES (1, 'existing-article', 0, now(), now())
                    """.formatted(schema));
            assertThat(migration.target("25").load().migrate().migrationsExecuted).isOne();
            String table = schema + ".blog_post";
            assertThat(jdbc.queryForObject("SELECT view_count FROM " + table, Long.class)).isZero();
            assertThatThrownBy(() -> jdbc.update("UPDATE " + table + " SET view_count = -1"))
                    .isInstanceOf(DataIntegrityViolationException.class)
                    .hasMessageContaining("ck_blog_post_view_count_non_negative");
            assertThatThrownBy(() -> jdbc.update("UPDATE " + table + " SET view_count = NULL"))
                    .isInstanceOf(DataIntegrityViolationException.class)
                    .hasMessageContaining("view_count");
        } finally {
            jdbc.execute("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
        }
    }

    @Test
    void mvcPreservesHttpsAndManagementProtectionAndIgnoresNonSameOrigin() throws Exception {
        Session owner = login("owner");
        BlogVo blog = transition(create(owner), "publish", 1, owner);
        mvc.perform(post(ARTICLE + "/views", blog.slug()).header("Sec-Fetch-Site", "same-origin"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value("HTTPS_REQUIRED"));
        mvc.perform(get(BLOGS + "/{id}", blog.id()).secure(true))
                .andExpect(status().isUnauthorized());
        mvc.perform(post(BLOGS + "/{id}/unpublish", blog.id()).secure(true).cookie(owner.cookie()))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value("CSRF_INVALID"));
        assertIgnored(view(blog.slug()), view(blog.slug()).header("Sec-Fetch-Site", "cross-site"),
                view(blog.slug()).header("Sec-Fetch-Site", "same-site").cookie(owner.cookie()));
        assertThat(count(blog)).isZero();
        assertThat(viewKeys(blog)).isZero();
    }

    @Test
    void publicPagesRoundTripThroughRedisWithoutCachingManagedOrSearchQueries() throws Exception {
        Session owner = login("owner");
        var viewed = transition(create(owner), "publish", 1, owner);
        var blog = transition(create(owner), "publish", 1, owner);
        String slug = "project-" + UUID.randomUUID();
        jdbc.update("""
                INSERT INTO project(slug, title, summary, status, is_featured, sort_order, version, published_at,
                                    created_at, updated_at)
                VALUES (?, 'Cache title', 'Summary', 1, 1, 0, 0, now(), now(), now())
                """, slug);
        mvc.perform(get("/api/v1/projects").secure(true))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.items[0].title").value("Cache title"));
        record(sameOriginView(viewed.slug())).andExpect(jsonPath("$.data").value(1));
        jdbc.update("UPDATE project SET title = 'Fresh title' WHERE slug = ?", slug);
        mvc.perform(get("/api/v1/projects").secure(true))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.items[0].title").value("Cache title"));
        mvc.perform(get("/api/v1/projects").secure(true).param("keyword", slug))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.items[0].title").value("Fresh title"));
        mvc.perform(get("/api/v1/projects").secure(true).param("view", "MANAGE").cookie(owner.cookie()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.items[0].title").value("Fresh title"));
        mvc.perform(get(BLOGS).secure(true)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.items[0].slug").value(blog.slug()));
        jdbc.update("UPDATE blog_post SET view_count = 9 WHERE id = ?", blog.id());
        mvc.perform(get(BLOGS).secure(true)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.items[0].viewCount").value(0));
        transition(blog, "unpublish", null, owner);
        mvc.perform(get("/api/v1/projects").secure(true))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.items[0].title").value("Fresh title"));
    }

    @Test
    void visibilityChangeInvalidatesArticleAndCatalogAndProfileSharesTheGeneration() throws Exception {
        Session owner = login("owner");
        var blog = transition(create(owner), "publish", 1, owner);
        jdbc.update("""
                INSERT INTO site_config(display_name, headline, intro, updated_at)
                VALUES ('Cache profile', 'Test', 'Test', now()) ON CONFLICT DO NOTHING
                """);
        jdbc.update("UPDATE site_config SET display_name = 'Cache profile'");
        mvc.perform(get("/api/v1/profile").secure(true)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.displayName").value("Cache profile"));
        mvc.perform(get(BLOGS + "/meta").secure(true)).andExpect(status().isOk());
        // 缩短 TTL 后若发生重新回填，TTL 会恢复到默认值，可区分命中和重复加载。
        var meta = redis.getBucket(redisKeys.publicRead("meta"), StringCodec.INSTANCE);
        assertThat(meta.remainTimeToLive()).isGreaterThan(120000L);
        assertThat(meta.expire(Duration.ofSeconds(60))).isTrue();
        record(sameOriginView(blog.slug())).andExpect(jsonPath("$.data").value(1));
        mvc.perform(get(BLOGS + "/meta").secure(true)).andExpect(status().isOk());
        assertThat(meta.remainTimeToLive()).isBetween(1L, 60000L);
        jdbc.update("UPDATE site_config SET display_name = 'Fresh profile'");
        mvc.perform(get("/api/v1/profile").secure(true)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.displayName").value("Cache profile"));
        mvc.perform(get(ARTICLE, blog.slug()).secure(true)).andExpect(status().isOk());
        mvc.perform(get(BLOGS + "/meta").secure(true)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].slug").value(blog.slug()));
        assertThat(redis.getBucket(redisKeys.publicRead("meta"), StringCodec.INSTANCE).isExists()).isTrue();
        var request = new BlogPropertiesRequest(blog.revision(), UUID.randomUUID().toString(),
                blog.title(), blog.summary(), blog.slug(), List.of(), false, 2, false, null);
        mvc.perform(ownerWrite(patch(BLOGS + "/{id}/properties", blog.id()), owner, request))
                .andExpect(status().isOk());
        mvc.perform(get(ARTICLE, blog.slug()).secure(true)).andExpect(status().isNotFound());
        mvc.perform(get(BLOGS + "/meta").secure(true)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data[*].slug", org.hamcrest.Matchers.not(org.hamcrest.Matchers.hasItem(blog.slug()))));
        mvc.perform(get("/api/v1/profile").secure(true)).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.displayName").value("Fresh profile"));
    }

    @Test
    void publicCacheHitsButCannotResurrectUnpublishedBody() throws Exception {
        Session owner = login("owner");
        var viewed = transition(create(owner), "publish", 1, owner);
        var blog = transition(create(owner), "publish", 1, owner);
        mvc.perform(get(ARTICLE, blog.slug()).secure(true))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.viewCount").value(0));
        RBucket<String> bucket = redis.getBucket(redisKeys.publicRead("article:" + blog.slug()), StringCodec.INSTANCE);
        String original = bucket.get();
        assertThat(original).contains(blog.slug());
        assertThat(bucket.remainTimeToLive()).isBetween(1L, 120000L);
        record(sameOriginView(viewed.slug())).andExpect(jsonPath("$.data").value(1));
        // 直接改统计列，区分真实缓存命中与重新查询；搜索必须实时读取。
        jdbc.update("UPDATE blog_post SET view_count = 7 WHERE id = ?", blog.id());
        mvc.perform(get(ARTICLE, blog.slug()).secure(true))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.viewCount").value(0));
        mvc.perform(get(BLOGS).secure(true).param("keyword", blog.slug()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.items[0].viewCount").value(7));
        transition(blog, "unpublish", null, owner);
        // 模拟写前的查询在提交后才回填，已撤下正文仍须拒绝。
        bucket.set(original, Duration.ofMinutes(1));
        mvc.perform(get(ARTICLE, blog.slug()).secure(true)).andExpect(status().isNotFound());
    }

    @Test
    void countsAnonymousAndDistinctAccountsAtOneIpWithoutRenewingOrChangingArticleState() throws Exception {
        Session owner = login("owner");
        BlogVo blog = transition(create(owner), "publish", 1, owner);
        Session reader = createReader();
        Map<String, Object> before = jdbc.queryForMap("""
                SELECT b.updated_at, d.revision FROM blog_post b JOIN document d ON d.id = b.document_id
                WHERE b.id = ?
                """, blog.id());
        String queued = queueSnapshot(blog);

        record(sameOriginView(blog.slug())).andExpect(jsonPath("$.data").value(1));
        RBucket<String> bucket = redis.getBucket(PREFIX + ":blog:view:" + blog.id() + ":ip:" + VISITOR_IP,
                StringCodec.INSTANCE);
        assertThat(bucket.remainTimeToLive()).isBetween(
                Duration.ofHours(8).minusMinutes(1).toMillis(), Duration.ofHours(8).toMillis());
        assertThat(bucket.expire(Duration.ofMinutes(3))).isTrue();
        long shortenedTtl = bucket.remainTimeToLive();
        assertIgnored(sameOriginView(blog.slug()));
        assertThat(bucket.remainTimeToLive()).isPositive().isLessThanOrEqualTo(shortenedTtl);
        assertThat(count(blog)).isOne();

        record(sameOriginView(blog.slug()).cookie(owner.cookie())).andExpect(jsonPath("$.data").value(2));
        record(sameOriginView(blog.slug()).cookie(reader.cookie())).andExpect(jsonPath("$.data").value(3));
        assertIgnored(sameOriginView(blog.slug()).cookie(owner.cookie()).with(LoginTestClient.newClientAddress()));
        assertThat(viewKeys(blog)).isEqualTo(3);
        assertThat(jdbc.queryForMap("""
                SELECT b.updated_at, d.revision FROM blog_post b JOIN document d ON d.id = b.document_id
                WHERE b.id = ?
                """, blog.id())).isEqualTo(before);
        assertThat(queueSnapshot(blog)).isEqualTo(queued);
        mvc.perform(get(ARTICLE, blog.slug()).secure(true))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.viewCount").value(3));
        mvc.perform(get(BLOGS).secure(true).param("keyword", blog.slug()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.items[0].viewCount").value(3));
        mvc.perform(get(BLOGS).secure(true).cookie(owner.cookie()).param("view", "MANAGE").param("keyword", blog.slug()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.items[0].viewCount").value(3));
        BlogVo offline = transition(blog, "unpublish", null, owner);
        assertThat(offline.viewCount()).isEqualTo(3);
        BlogVo restored = transition(offline, "restore", null, owner);
        assertThat(restored.viewCount()).isEqualTo(3);
        BlogContentRequest save = new BlogContentRequest(
                restored.revision(), UUID.randomUUID().toString(), "# New draft", false);
        MockHttpServletResponse saved = mvc.perform(ownerWrite(patch(BLOGS + "/{id}", blog.id()), owner, save))
                .andExpect(status().isOk()).andReturn().getResponse();
        assertThat(transition(readBlog(saved.getContentAsByteArray()), "publish", 1, owner).viewCount()).isEqualTo(3);

        assertThat(bucket.expire(Duration.ZERO)).isTrue();
        record(sameOriginView(blog.slug())).andExpect(jsonPath("$.data").value(4));
    }

    @Test
    void onlyCurrentPublicArticlesWithAnExactSlugAndFormalContentAreCounted() throws Exception {
        Session owner = login("owner");
        BlogVo draft = create(owner);
        BlogVo missingFormal = create(owner);
        jdbc.update("UPDATE document SET publish_status = 1 WHERE id = ?", missingFormal.documentId());
        BlogVo offline = transition(transition(create(owner), "publish", 1, owner), "unpublish", null, owner);
        BlogVo level2 = transition(create(owner), "publish", 2, owner);
        BlogVo level3 = transition(create(owner), "publish", 3, owner);
        for (BlogVo article : List.of(draft, missingFormal, offline, level2, level3)) {
            assertIgnored(sameOriginView(article.slug()).cookie(owner.cookie()));
            assertThat(count(article)).isZero();
            assertThat(viewKeys(article)).isZero();
        }
        BlogVo published = transition(create(owner), "publish", 1, owner);
        String viewPattern = PREFIX + ":blog:view:*";
        long keysBefore = countRedisKeys(viewPattern);
        assertIgnored(sameOriginView("missing-" + UUID.randomUUID()),
                sameOriginView(published.slug().toUpperCase(Locale.ROOT)),
                sameOriginView(published.slug()).with(request -> {
                    request.setRemoteAddr(" ");
                    return request;
                }));
        assertThat(count(published)).isZero();
        assertThat(viewKeys(published)).isZero();
        assertThat(countRedisKeys(viewPattern)).isEqualTo(keysBefore);
    }

    @Test
    void databaseWriteFailureKeepsRedisClaimAndReturnsEmptySuccess() throws Exception {
        Session owner = login("owner");
        BlogVo blog = transition(create(owner), "publish", 1, owner);
        jdbc.update("UPDATE blog_post SET view_count = ? WHERE id = ?", Long.MAX_VALUE, blog.id());
        assertIgnored(sameOriginView(blog.slug()));
        assertThat(count(blog)).isEqualTo(Long.MAX_VALUE);
        assertThat(viewKeys(blog)).isOne();

        jdbc.update("UPDATE blog_post SET view_count = 0 WHERE id = ?", blog.id());
        assertIgnored(sameOriginView(blog.slug()));
        assertThat(count(blog)).isZero();
    }

    @Test
    void redisTokenReadFailureNeverFallsBackToAnonymousIp() throws Exception {
        Session owner = login("owner");
        BlogVo blog = transition(create(owner), "publish", 1, owner);
        String tokenKey = redisKeys.saToken(StpUtil.getStpLogic().splicingKeyTokenValue(owner.cookie().getValue()));
        assertThat(redis.getBucket(tokenKey).delete()).isTrue();
        redis.getList(tokenKey).add("wrong redis data type");

        assertIgnored(sameOriginView(blog.slug()).cookie(owner.cookie()));
        assertThat(count(blog)).isZero();
        assertThat(viewKeys(blog)).isZero();
    }

    @Test
    void redisWriteFailureReturnsEmptySuccessWithoutCounting() throws Exception {
        Session owner = login("owner");
        BlogVo blog = transition(create(owner), "publish", 1, owner);
        try (var connection = redisConnectionFactory.getConnection()) {
            RedisServerCommands commands = connection.serverCommands();
            assertThat(commands.getConfig("maxmemory-policy").getProperty("maxmemory-policy")).isEqualTo("noeviction");
            String previous = commands.getConfig("maxmemory").getProperty("maxmemory");
            try {
                commands.setConfig("maxmemory", "1");
                assertIgnored(sameOriginView(blog.slug()));
                assertThat(count(blog)).isZero();
                assertThat(viewKeys(blog)).isZero();
            } finally {
                commands.setConfig("maxmemory", previous);
            }
        }
        record(sameOriginView(blog.slug())).andExpect(jsonPath("$.data").value(1));
    }

    private BlogVo create(Session owner) throws Exception {
        BlogRequest request = new BlogRequest(null, UUID.randomUUID().toString(), "view-" + UUID.randomUUID(),
                "View count fixture", "Summary", "# Public fixture", List.of(), false, false);
        MvcResult result = mvc.perform(ownerWrite(post(BLOGS), owner, request))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.viewCount").value(0)).andReturn();
        return readBlog(result.getResponse().getContentAsByteArray());
    }

    private BlogVo transition(BlogVo article, String action, Integer visibility, Session owner) throws Exception {
        BlogRevisionRequest request = new BlogRevisionRequest(article.revision(), UUID.randomUUID().toString(),
                visibility, visibility == null ? null : visibility == 1, null);
        MvcResult result = mvc.perform(ownerWrite(post(BLOGS + "/{id}/" + action, article.id()), owner, request))
                .andExpect(status().isOk()).andReturn();
        return readBlog(result.getResponse().getContentAsByteArray());
    }

    private BlogVo readBlog(byte[] body) {
        return json.treeToValue(json.readTree(body).path("data"), BlogVo.class);
    }

    private MockHttpServletRequestBuilder ownerWrite(MockHttpServletRequestBuilder request, Session owner, Object body) {
        return request.secure(true).cookie(owner.cookie()).header(AuthConstants.CSRF_HEADER_NAME, owner.csrf())
                .contentType("application/json").content(json.writeValueAsString(body));
    }

    private Session createReader() throws Exception {
        String normalName = "reader-" + UUID.randomUUID().toString().substring(0, 8);
        jdbc.update("""
                INSERT INTO user_account (username, password_hash, type, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, now(), now())
                """, normalName, passwordHasher.encode(PASSWORD), AccountType.NORMAL.code(),
                AccountStatus.ENABLED.code());
        return login(normalName);
    }

    private Session login(String username) throws Exception {
        MockHttpServletResponse result = mvc.perform(post(AuthConstants.AUTH_SESSION_PATH).secure(true)
                        .with(LoginTestClient.newClientAddress()).header("Origin", "http://127.0.0.1:3000")
                        .contentType("application/json").content(LoginTestClient.encryptedLoginBody(json, username, PASSWORD)))
                .andExpect(status().isOk()).andReturn().getResponse();
        String csrf = json.readTree(result.getContentAsByteArray()).path("data").path("csrfToken").asText();
        assertThat(result.getCookie(AuthConstants.SESSION_COOKIE_NAME)).isNotNull();
        assertThat(csrf).isNotBlank();
        return new Session(result.getCookie(AuthConstants.SESSION_COOKIE_NAME), csrf);
    }

    private MockHttpServletRequestBuilder view(String slug) {
        return post(ARTICLE + "/views", slug).secure(true).with(request -> {
            request.setRemoteAddr(VISITOR_IP);
            return request;
        });
    }

    private MockHttpServletRequestBuilder sameOriginView(String slug) {
        return view(slug).header("Sec-Fetch-Site", "same-origin");
    }

    private ResultActions record(MockHttpServletRequestBuilder request) throws Exception {
        return mvc.perform(request).andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.code").value("OK"));
    }

    private void assertIgnored(MockHttpServletRequestBuilder... requests) throws Exception {
        for (var request : requests) {
            record(request).andExpect(jsonPath("$.data").hasJsonPath())
                    .andExpect(jsonPath("$.data").value(nullValue()));
        }
    }

    private long count(BlogVo article) {
        return jdbc.queryForObject("SELECT view_count FROM blog_post WHERE id = ?", Long.class, article.id());
    }

    private String queueSnapshot(BlogVo article) {
        return jdbc.queryForObject("""
                SELECT to_jsonb(q)::text FROM knowledge_source_sync_queue q WHERE q.source_id = ?
                """, String.class, article.documentId());
    }

    private long viewKeys(BlogVo article) {
        return countRedisKeys(redisKeys.blogView(article.id(), "*"));
    }

    private long countRedisKeys(String pattern) {
        try (var keys = redis.getKeys().getKeysStreamByPattern(pattern)) {
            return keys.count();
        }
    }

    /** 真实登录结果携带的 Cookie 与 CSRF。 */
    private record Session(
            // 登录响应签发的会话
            Cookie cookie,

            // 管理写请求使用的 CSRF 令牌
            String csrf) {}
}
