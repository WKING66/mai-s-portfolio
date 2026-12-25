package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.amai.portfolio.asset.api.*;
import dev.amai.portfolio.blog.api.BlogKnowledgeSource;
import dev.amai.portfolio.blog.entity.request.BlogContentRequest;
import dev.amai.portfolio.blog.entity.request.BlogPropertiesRequest;
import dev.amai.portfolio.blog.entity.request.BlogRequest;
import dev.amai.portfolio.blog.entity.request.BlogRevisionRequest;
import dev.amai.portfolio.blog.entity.vo.BlogVo;
import dev.amai.portfolio.blog.enums.BlogAction;
import dev.amai.portfolio.blog.service.BlogService;
import dev.amai.portfolio.common.ContentListRequest;
import dev.amai.portfolio.document.api.DocumentExportService;
import dev.amai.portfolio.document.api.DocumentImportTaskService;
import dev.amai.portfolio.document.api.DocumentKnowledgeSource;
import dev.amai.portfolio.document.api.DocumentPublicationOptions;
import dev.amai.portfolio.document.api.DocumentService;
import dev.amai.portfolio.document.enums.ContentStage;
import dev.amai.portfolio.document.enums.DocumentPublishStatus;
import dev.amai.portfolio.document.enums.DocumentVisibilityLevel;
import dev.amai.portfolio.document.enums.ResourceStatus;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncAction;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncError;
import dev.amai.portfolio.knowledge.component.DocumentAuthSnapshot;
import dev.amai.portfolio.knowledge.component.PublicSiteCatalogSnapshot;
import dev.amai.portfolio.knowledge.exception.LeaseExpiredException;
import dev.amai.portfolio.knowledge.mapper.KnowledgeQueueMapper;
import dev.amai.portfolio.knowledge.service.KnowledgeSyncService;
import dev.amai.portfolio.portfolio.entity.request.ProjectRequest;
import dev.amai.portfolio.portfolio.entity.request.ProjectVersionRequest;
import dev.amai.portfolio.portfolio.entity.request.UpdateProfileRequest;
import dev.amai.portfolio.portfolio.entity.vo.ProjectEditorVo;
import dev.amai.portfolio.portfolio.entity.vo.SiteProfileVo;
import dev.amai.portfolio.portfolio.service.ProjectService;
import dev.amai.portfolio.portfolio.service.SiteProfileService;
import dev.amai.portfolio.security.context.AccountContext;
import dev.amai.portfolio.security.password.PasswordHasher;
import jakarta.servlet.http.Cookie;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.stream.IntStream;
import org.flywaydb.core.Flyway;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import dev.amai.portfolio.storage.*;
import dev.amai.portfolio.system.api.*;
import dev.amai.portfolio.system.enums.AccountStatus;
import dev.amai.portfolio.system.enums.AccountType;
import dev.amai.portfolio.system.service.TaxonomyBootstrapService;
import dev.amai.portfolio.web.exception.*;

import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.mockito.MockedStatic;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

import java.awt.image.BufferedImage;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.*;
import java.util.zip.ZipInputStream;

import javax.imageio.ImageIO;

/** 只接受独立测试库，完整运行真实 Flyway/MyBatis/事务；不读取开发库。 */
@SpringBootTest(
        properties = {
            "spring.profiles.active=test",
            "site-guide.ai-server-token=integration-knowledge-token",
            "site-guide.ai-base-url=http://127.0.0.1:1",
            "spring.datasource.druid.url=${BLOG_TEST_JDBC_URL}",
            "spring.datasource.druid.username=${BLOG_TEST_JDBC_USERNAME:postgres}",
            "spring.datasource.druid.password=${BLOG_TEST_JDBC_PASSWORD:}",
            "spring.datasource.druid.initial-size=0",
            "portfolio.redis.key-prefix=blog-document-test:",
            "portfolio.api-log.max-payload-length=2048",
            "portfolio.api-log.additional-sensitive-fields[0]=content",
            "portfolio.security.allowed-origins[0]=https://test.example",
            "portfolio.security.login-attempt-window=5m",
            "portfolio.bootstrap.enabled=false",
            "spring.flyway.enabled=true",
            "portfolio.media.storage=local",
            "portfolio.site-origin=https://example.test"
        })
@org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc
@EnabledIfEnvironmentVariable(
        named = "BLOG_TEST_JDBC_URL",
        matches = "jdbc:postgresql://127\\.0\\.0\\.1:[0-9]+/blog_document_test(?:_[a-z0-9_]+)?")
class BlogDocumentLifecycleTest extends AuthKeyTestSupport {
    @MockitoBean org.redisson.api.RedissonClient redis;
    @MockitoBean ObjectStorage storage;
    @MockitoBean dev.amai.portfolio.document.component.RemoteResourceFetcher remote;
    @Autowired BlogService blogs;
    @Autowired DocumentService documents;
    @Autowired DocumentExportService exports;
    @Autowired AssetFileService files;
    @Autowired JdbcTemplate jdbc;
    @Autowired org.springframework.test.web.servlet.MockMvc mvc;
    @Autowired javax.sql.DataSource dataSource;
    @Autowired KnowledgeSyncService sync;
    @Autowired DocumentAuthSnapshot authorization;
    @Autowired PublicSiteCatalogSnapshot siteCatalog;
    @Autowired ProjectService projectService;
    @Autowired SiteProfileService siteProfileService;
    @Autowired TaxonomyBootstrapService taxonomyBootstrapService;
    @Autowired DocumentKnowledgeSource documentKnowledgeSource;
    @Autowired BlogKnowledgeSource blogKnowledgeSource;
    @Autowired KnowledgeQueueMapper knowledgeQueueMapper;
    @Autowired PlatformTransactionManager transactions;
    @Autowired PasswordHasher passwords;
    @Autowired JsonMapper json;
    private final Map<String, byte[]> objects = new HashMap<>();
    private long account;
    private MockedStatic<AccountContext> identity;

    @BeforeEach
    void prepare() throws Exception {
        jdbc.execute(
                "TRUNCATE"
                    + " knowledge_source_sync_queue,site_config,blog_post,document,document_content,document_resource,document_content_tag,"
                    + "document_import_task,document_processing_task,media_asset,user_account"
                    + " CASCADE");
        account =
                jdbc.queryForObject(
                        "INSERT INTO"
                            + " user_account(username,type,password_hash,status,created_at,updated_at)"
                            + " VALUES (?,0,'unused',0,now(),now()) RETURNING id",
                        Long.class,
                        "blog-test-" + UUID.randomUUID());
        identity = bindIdentity();
        when(storage.store(any()))
                .thenAnswer(
                        call -> {
                            ObjectStorageWriteRequest r = call.getArgument(0);
                            objects.put(r.objectKey(), r.inputStream().readAllBytes());
                            return new StoredObject(r.objectKey(), r.byteSize(), "etag");
                        });
        when(storage.open(anyString()))
                .thenAnswer(
                        call -> {
                            byte[] bytes = objects.get(call.getArgument(0));
                            if (bytes == null) throw new IllegalStateException("missing");
                            return new StoredObjectContent(
                                    new ByteArrayInputStream(bytes), bytes.length);
                        });
        when(remote.fetch(anyString(), anyInt(), anyLong()))
                .thenReturn(
                        new dev.amai.portfolio.document.entity.domain.DocumentInputResource(
                                "https://example.com/a.png",
                                "image/png",
                                png(),
                                dev.amai.portfolio.document.enums.ResourceSource.REMOTE));
        doAnswer(
                        call -> {
                            objects.remove(call.getArgument(0));
                            return null;
                        })
                .when(storage)
                .delete(anyString());
    }

    @AfterEach
    void releaseIdentity() {
        if (identity != null) {
            identity.close();
        }
    }

    private MockedStatic<AccountContext> bindIdentity() {
        var mock = mockStatic(AccountContext.class);
        mock.when(AccountContext::currentAccount)
                .thenReturn(new AccountContext.Account(account, "blog-test", List.of("OWNER")));
        return mock;
    }

    private BlogVo create(String slug, String title, String body, boolean download) {
        return blogs.create(new BlogRequest(null, requestId(), slug, title, "summary", body,
                List.of(), download, false, java.util.List.of()));
    }

    private BlogVo edit(BlogVo old, String slug, String title, String body, boolean download) {
        var properties = blogs.saveProperties(old.id(), new BlogPropertiesRequest(old.revision(),
                requestId(), title, "summary", slug, List.of(), download));
        return blogs.saveContent(old.id(), new BlogContentRequest(properties.revision(),
                requestId(), body, false, java.util.List.of()));
    }

    private BlogVo transition(BlogVo old, BlogAction action) {
        return blogs.transition(old.id(), new BlogRevisionRequest(old.revision(), requestId()), action);
    }

    private String requestId() {
        return UUID.randomUUID().toString();
    }

    private byte[] png() throws Exception {
        var output = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(2, 2, BufferedImage.TYPE_INT_RGB), "png", output);
        return output.toByteArray();
    }





    @Test
    void publicMetadataReadsFormalTitlesAndOmitsDocumentsOutsideL1Publication() throws Exception {
        BlogVo publicBlog = transition(create("public-meta", "Formal title", "# Formal", false), BlogAction.PUBLISH);
        BlogVo second = transition(create("second-meta", "Second title", "# Formal", false), BlogAction.PUBLISH);
        edit(publicBlog, "public-meta", "Working draft title", "# Draft", false);
        jdbc.update("UPDATE document SET ai_index_enabled = false WHERE id = ?", publicBlog.documentId());
        jdbc.update("UPDATE blog_post SET published_at = '2026-01-01 10:00:00' WHERE id IN (?, ?)",
                publicBlog.id(), second.id());
        create("draft-meta", "Draft only", "# Draft", false);
        BlogVo offline = transition(create("offline-meta", "Offline", "# Formal", false), BlogAction.PUBLISH);
        transition(offline, BlogAction.UNPUBLISH);
        publishRestrictedMetadataFixture("restricted-meta", DocumentVisibilityLevel.L2);
        publishRestrictedMetadataFixture("private-meta", DocumentVisibilityLevel.L3);
        identity.close();
        identity = null;

        mvc.perform(get("/api/v1/blogs/meta"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(2))
                .andExpect(jsonPath("$.data[0].slug").value("second-meta"))
                .andExpect(jsonPath("$.data[1].slug").value("public-meta"))
                .andExpect(jsonPath("$.data[1].title").value("Formal title"))
                .andExpect(jsonPath("$.data[1].publishedAt").isString())
                .andExpect(jsonPath("$.data[1].length()").value(4));
        mvc.perform(get("/api/v1/blogs/meta").param("slugs",
                        "public-meta", "draft-meta", "offline-meta", "restricted-meta", "private-meta", "no-match"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(1))
                .andExpect(jsonPath("$.data[0].slug").value("public-meta"));
    }

    private void publishRestrictedMetadataFixture(String slug, DocumentVisibilityLevel visibility) {
        BlogVo draft = create(slug, "Restricted", "# Formal", false);
        blogs.transition(draft.id(), new BlogRevisionRequest(
                draft.revision(), requestId(), visibility.code(), false, null), BlogAction.PUBLISH);
    }

    @Test
    void ownerKnowledgeApiFiltersAndMutatesTheActualQueue() throws Exception {
        BlogVo published = transition(create("vector-100-percent", "Embedding status", "# Formal", false),
                BlogAction.PUBLISH);
        long id = documentId(published);
        KnowledgeSyncService.Claim claim = sync.claim(1).claims().getFirst();
        sync.fail(claim.queueId(), lease(claim), KnowledgeSyncError.PROJECTION.code(), true);
        long legacyId = documentId(create("legacy-backfill", "Legacy status", "# Formal", false));
        jdbc.update("UPDATE document_content SET stage = 1 WHERE document_id = ?", legacyId);
        jdbc.update("UPDATE document SET publish_status = 1 WHERE id = ?", legacyId);
        identity.close();
        identity = null;

        String path = "/api/v1/admin/knowledge";
        mvc.perform(get(path + "/documents"))
                .andExpect(status().isUnauthorized());
        String password = "knowledge-tests-only-password";
        String hash = passwords.encode(password);
        jdbc.update("UPDATE user_account SET username = 'knowledge-owner', password_hash = ?, status = ? WHERE id = ?",
                hash, AccountStatus.ENABLED.code(), account);
        jdbc.update("""
                INSERT INTO user_account(username, type, password_hash, status, created_at, updated_at)
                VALUES ('knowledge-visitor', ?, ?, ?, now(), now())
                """, AccountType.NORMAL.code(), hash, AccountStatus.ENABLED.code());
        AdminSession visitor = loginForKnowledge("knowledge-visitor", password);
        mvc.perform(get(path + "/overview").cookie(visitor.cookie()))
                .andExpect(status().isForbidden());
        mvc.perform(post(path + "/documents/{id}/retry", id).cookie(visitor.cookie())
                        .header(AuthConstants.CSRF_HEADER_NAME, visitor.csrf()))
                .andExpect(status().isForbidden());

        AdminSession owner = loginForKnowledge("knowledge-owner", password);
        mvc.perform(get(path + "/documents").cookie(owner.cookie()).param("keyword", "PERCENT")
                        .param("indexStatus", "FAILED").param("visibilityLevel", "L1"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.total").value(1))
                .andExpect(jsonPath("$.data.items[0].id").value(id))
                .andExpect(jsonPath("$.data.items[0].blogId").value(published.id()))
                .andExpect(jsonPath("$.data.items[0].failureReason").value("PROJECTION"));
        mvc.perform(get(path + "/documents").cookie(owner.cookie()).param("keyword", "%"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.total").value(0));
        mvc.perform(get(path + "/overview").cookie(owner.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.documents.syncedDocuments").value(0))
                .andExpect(jsonPath("$.data.queueCounts.TERMINAL").value(1))
                .andExpect(jsonPath("$.data.queueCounts.LEASED").value(0));
        mvc.perform(post(path + "/documents/{id}/retry", id).cookie(owner.cookie()))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value("CSRF_INVALID"));
        mvc.perform(post(path + "/documents/{id}/retry", id).cookie(owner.cookie())
                        .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.changeSeq").value(claim.changeSeq()));

        String visibilityBody = """
                {"revision":%d,"requestId":"%s","visibilityLevel":"L2"}
                """.formatted(published.revision(), requestId());
        for (int submission = 0; submission < 2; submission++) {
            mvc.perform(patch(path + "/documents/{id}/visibility", id).cookie(owner.cookie())
                            .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf())
                            .contentType("application/json").content(visibilityBody))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.revision").value(published.revision() + 1));
        }
        mvc.perform(get(path + "/documents/{id}", id).cookie(owner.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.visibilityLevel").value("L2"))
                .andExpect(jsonPath("$.data.status").value("PUBLISHED"));
        jdbc.update("UPDATE document_content SET title = 'Changed projection' WHERE document_id = ?", id);
        mvc.perform(post(path + "/sync/reconcile").cookie(owner.cookie())
                        .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf()).contentType("application/json")
                        .content("{\"documentIds\":[%d],\"dryRun\":true}".formatted(id)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.mismatched").value(1))
                .andExpect(jsonPath("$.data.repaired").value(0));
        assertThat(sequence(id)).isEqualTo(claim.changeSeq() + 1);
        mvc.perform(post(path + "/sync/reconcile").cookie(owner.cookie())
                        .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf()).contentType("application/json")
                        .content("{\"documentIds\":[%d]}".formatted(id)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.checked").value(1))
                .andExpect(jsonPath("$.data.repaired").value(1));
        assertThat(sequence(id)).isEqualTo(claim.changeSeq() + 2);

        for (boolean dryRun : List.of(true, false)) {
            mvc.perform(post(path + "/sync/backfill").cookie(owner.cookie())
                            .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf()).contentType("application/json")
                            .content("{\"documentIds\":[%d,%d],\"dryRun\":%s}".formatted(legacyId, id, dryRun)))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.scanned").value(2))
                    .andExpect(jsonPath("$.data.enqueued").value(1))
                    .andExpect(jsonPath("$.data.skipped").value(1));
            if (dryRun) {
                assertThat(sequence(legacyId)).isNull();
            }
        }
        assertThat(sequence(legacyId)).isEqualTo(1);
    }

    @Test
    void maintenanceRejectsMisspelledFieldsWithoutExpandingOrExecutingTheCommand() throws Exception {
        BlogVo published = transition(create("reconcile-strict", "Before drift", "# Formal", false), BlogAction.PUBLISH);
        long publishedId = documentId(published);
        jdbc.update("UPDATE document_content SET title = 'After drift' WHERE document_id = ?", publishedId);
        long legacyId = documentId(create("backfill-strict", "Legacy", "# Formal", false));
        jdbc.update("UPDATE document_content SET stage = 1 WHERE document_id = ?", legacyId);
        jdbc.update("UPDATE document SET publish_status = 1 WHERE id = ?", legacyId);
        AdminSession owner = loginKnowledgeOwner();

        String prefix = "/api/v1/admin/knowledge/sync/";
        for (String command : List.of("reconcile", "backfill")) {
            long selectedId = command.equals("reconcile") ? publishedId : legacyId;
            for (String body : List.of(
                    "{\"documentIds\":[%d],\"dryrun\":true}".formatted(selectedId),
                    "{\"documentId\":[],\"dryRun\":false}")) {
                mvc.perform(post(prefix + command).cookie(owner.cookie())
                                .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf())
                                .contentType("application/json").content(body))
                        .andExpect(status().isBadRequest())
                        .andExpect(jsonPath("$.code").value("MALFORMED_REQUEST"));
            }
            mvc.perform(post(prefix + command).cookie(owner.cookie())
                            .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf())
                            .contentType("application/json").content("{\"documentIds\":[]}"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath(command.equals("reconcile") ? "$.data.checked" : "$.data.scanned").value(0));
        }
        assertThat(sequence(publishedId)).isEqualTo(1);
        assertThat(sequence(legacyId)).isNull();
    }

    @Test
    void terminalPurgeSurvivesPermanentDeletionAndCanBeRetriedByItsSourceId() throws Exception {
        BlogVo published = transition(create("failed-orphan-purge", "To delete", "# Formal", false), BlogAction.PUBLISH);
        long id = documentId(published);
        KnowledgeSyncService.Claim build = sync.claim(1).claims().getFirst();
        sync.complete(build.queueId(), lease(build), 1);
        BlogVo unpublished = transition(published, BlogAction.UNPUBLISH);
        blogs.delete(unpublished.id(), new BlogRevisionRequest(unpublished.revision(), requestId()));
        KnowledgeSyncService.Claim purge = sync.claim(1).claims().getFirst();
        assertThat(purge.action()).isEqualTo(KnowledgeSyncAction.PURGE.code());
        sync.fail(purge.queueId(), lease(purge), KnowledgeSyncError.VENDOR.code(), true);

        BlogVo unrelated = transition(create("failed-build", "Build", "# Formal", false), BlogAction.PUBLISH);
        KnowledgeSyncService.Claim failedBuild = sync.claim(1).claims().getFirst();
        assertThat(failedBuild.sourceId()).isEqualTo(unrelated.documentId());
        sync.fail(failedBuild.queueId(), lease(failedBuild), KnowledgeSyncError.PROJECTION.code(), true);
        AdminSession owner = loginKnowledgeOwner();

        String prefix = "/api/v1/admin/knowledge";
        String failedCleanups = prefix + "/sync/failed-cleanups";
        mvc.perform(get(prefix + "/documents/{id}", id).cookie(owner.cookie()))
                .andExpect(status().isNotFound());
        mvc.perform(get(failedCleanups).cookie(owner.cookie()).param("size", "1"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.total").value(1))
                .andExpect(jsonPath("$.data.items[0].sourceId").value(id))
                .andExpect(jsonPath("$.data.items[0].sourceType").value("DOCUMENT"))
                .andExpect(jsonPath("$.data.items[0].action").value("PURGE"))
                .andExpect(jsonPath("$.data.items[0].sourceDeleted").value(true))
                .andExpect(jsonPath("$.data.items[0].failureReason").value("VENDOR"))
                .andExpect(jsonPath("$.data.items[0].attemptCount").value(1))
                .andExpect(jsonPath("$.data.items[0].updatedAt").isNotEmpty());
        mvc.perform(get(failedCleanups).cookie(owner.cookie()).param("page", "2").param("size", "1"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.total").value(1))
                .andExpect(jsonPath("$.data.items").isEmpty());
        mvc.perform(post(prefix + "/documents/{id}/retry", id).cookie(owner.cookie())
                        .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.changeSeq").value(purge.changeSeq()))
                .andExpect(jsonPath("$.data.status").value(0));
        mvc.perform(get(failedCleanups).cookie(owner.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.total").value(0));
        KnowledgeSyncService.Claim retry = sync.claim(1).claims().getFirst();
        assertThat(retry.sourceId()).isEqualTo(id);
        assertThat(retry.action()).isEqualTo(KnowledgeSyncAction.PURGE.code());
        assertThat(retry.attemptCount()).isEqualTo(1);
        sync.complete(retry.queueId(), lease(retry), 0);
        mvc.perform(post(prefix + "/documents/{id}/retry", id).cookie(owner.cookie())
                        .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf()))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("SOURCE_NOT_QUEUED"));
    }

    @Test
    void visibilityRejectsNumbersAndStringifiedOrdinals() throws Exception {
        BlogVo draft = create("visibility-enum", "Restricted", "# Formal", false);
        BlogVo restricted = blogs.transition(draft.id(), new BlogRevisionRequest(draft.revision(),
                requestId(), 3, true, null), BlogAction.PUBLISH);
        AdminSession owner = loginKnowledgeOwner();

        String path = "/api/v1/admin/knowledge/documents/{id}";
        for (String value : List.of("0", "1", "2", "\"0\"", "\"l1\"")) {
            String body = """
                    {"revision":%d,"requestId":"%s","visibilityLevel":%s}
                    """.formatted(restricted.revision(), requestId(), value);
            mvc.perform(patch(path + "/visibility", restricted.documentId()).cookie(owner.cookie())
                            .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf())
                            .contentType("application/json").content(body))
                    .andExpect(status().isUnprocessableEntity());
        }
        mvc.perform(get(path, restricted.documentId()).cookie(owner.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.visibilityLevel").value("L3"))
                .andExpect(jsonPath("$.data.revision").value(restricted.revision()));
        assertThat(sequence(restricted.documentId())).isNull();
    }

    @Test
    void noOpVisibilityChangeReservesTheRequestIdAndSupportsReplay() throws Exception {
        BlogVo published = transition(create("visibility-replay", "Same level", "# Formal", false), BlogAction.PUBLISH);
        AdminSession owner = loginKnowledgeOwner();
        String path = "/api/v1/admin/knowledge/documents/{id}";
        String requestId = requestId();
        String body = """
                {"revision":%d,"requestId":"%s","visibilityLevel":"L1"}
                """.formatted(published.revision(), requestId);
        for (int submission = 0; submission < 2; submission++) {
            mvc.perform(patch(path + "/visibility", published.documentId()).cookie(owner.cookie())
                            .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf())
                            .contentType("application/json").content(body))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.revision").value(published.revision() + 1));
        }
        mvc.perform(patch(path + "/visibility", published.documentId()).cookie(owner.cookie())
                        .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf())
                        .contentType("application/json").content(body.replace("L1", "L3")))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("REQUEST_ID_CONFLICT"));
        mvc.perform(get(path, published.documentId()).cookie(owner.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.visibilityLevel").value("L1"));
        assertThat(sequence(published.documentId())).isEqualTo(1);
    }

    @Test
    void knowledgeDocumentsExposeDraftAndFormalContentIndependentlyOfPublicationStatus() throws Exception {
        BlogVo draft = create("knowledge-draft", "Draft only", "# Draft", false);
        BlogVo published = transition(create("knowledge-published", "Published", "# Formal", false),
                BlogAction.PUBLISH);
        BlogVo publishedWithDraft = transition(create("knowledge-working-draft", "Published", "# Formal", false),
                BlogAction.PUBLISH);
        publishedWithDraft = edit(publishedWithDraft, "knowledge-working-draft", "Working draft", "# Draft", false);
        BlogVo offline = transition(create("knowledge-offline", "Offline", "# Formal", false), BlogAction.PUBLISH);
        offline = transition(offline, BlogAction.UNPUBLISH);
        BlogVo offlineWithDraft = transition(create("knowledge-offline-draft", "Published", "# Formal", false),
                BlogAction.PUBLISH);
        offlineWithDraft = edit(offlineWithDraft, "knowledge-offline-draft", "Working draft", "# Draft", false);
        offlineWithDraft = transition(offlineWithDraft, BlogAction.UNPUBLISH);
        AdminSession owner = loginKnowledgeOwner();

        String path = "/api/v1/admin/knowledge/documents";
        byte[] responseBody = mvc.perform(get(path).cookie(owner.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.total").value(5))
                .andReturn().getResponse().getContentAsByteArray();
        JsonNode response = json.readTree(responseBody);
        assertThat(response.at("/data/items").values())
                .extracting(row -> row.required("id").longValue(), row -> row.required("status").stringValue(),
                        row -> row.required("hasDraft").booleanValue(), row -> row.required("hasPublished").booleanValue())
                .containsExactlyInAnyOrder(
                        tuple(draft.documentId(), "UNPUBLISHED", true, false),
                        tuple(published.documentId(), "PUBLISHED", false, true),
                        tuple(publishedWithDraft.documentId(), "PUBLISHED", true, true),
                        tuple(offline.documentId(), "OFFLINE", false, true),
                        tuple(offlineWithDraft.documentId(), "OFFLINE", true, true));
        mvc.perform(get(path + "/{id}", offline.documentId()).cookie(owner.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("OFFLINE"))
                .andExpect(jsonPath("$.data.hasDraft").value(false))
                .andExpect(jsonPath("$.data.hasPublished").value(true));
        mvc.perform(get(path + "/{id}", offlineWithDraft.documentId()).cookie(owner.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("OFFLINE"))
                .andExpect(jsonPath("$.data.hasDraft").value(true))
                .andExpect(jsonPath("$.data.hasPublished").value(true));
    }

    @Test
    void knowledgeDocumentsFilterPublicationStatusBeforePagination() throws Exception {
        BlogVo draft = create("filter-draft", "Draft", "# Draft", false);
        BlogVo publicBlog = transition(create("filter-public", "Public", "# Formal", false), BlogAction.PUBLISH);
        BlogVo restrictedDraft = create("filter-restricted", "Restricted", "# Formal", false);
        BlogVo restrictedBlog = blogs.transition(restrictedDraft.id(), new BlogRevisionRequest(
                restrictedDraft.revision(), requestId(), DocumentVisibilityLevel.L2.code(), true, null),
                BlogAction.PUBLISH);
        BlogVo disabledDraft = create("filter-disabled", "Index disabled", "# Formal", false);
        BlogVo disabledBlog = blogs.transition(disabledDraft.id(), new BlogRevisionRequest(
                disabledDraft.revision(), requestId(), DocumentVisibilityLevel.L2.code(), false, null),
                BlogAction.PUBLISH);
        BlogVo offlineDraft = create("filter-offline", "Offline", "# Formal", false);
        BlogVo offlineBlog = blogs.transition(offlineDraft.id(), new BlogRevisionRequest(
                offlineDraft.revision(), requestId(), DocumentVisibilityLevel.L2.code(), true, null),
                BlogAction.PUBLISH);
        offlineBlog = transition(offlineBlog, BlogAction.UNPUBLISH);
        AdminSession owner = loginKnowledgeOwner();
        String path = "/api/v1/admin/knowledge/documents";

        assertKnowledgeDocumentPage(get(path).param("publishStatus", "UNPUBLISHED"), owner, 1, draft.documentId());
        assertKnowledgeDocumentPage(get(path).param("publishStatus", "PUBLISHED"), owner, 3,
                publicBlog.documentId(), restrictedBlog.documentId(), disabledBlog.documentId());
        assertKnowledgeDocumentPage(get(path).param("publishStatus", "OFFLINE"), owner, 1, offlineBlog.documentId());
        assertKnowledgeDocumentPage(get(path).param("publishStatus", "PUBLISHED")
                .param("visibilityLevel", "L2").param("indexStatus", "PENDING").param("size", "1"),
                owner, 1, restrictedBlog.documentId());
        assertKnowledgeDocumentPage(get(path).param("publishStatus", "PUBLISHED")
                .param("visibilityLevel", "L2").param("indexStatus", "PENDING").param("size", "1").param("page", "2"),
                owner, 1);
    }

    private void assertKnowledgeDocumentPage(MockHttpServletRequestBuilder request, AdminSession owner,
            int expectedTotal, Long... expectedDocumentIds) throws Exception {
        byte[] responseBody = mvc.perform(request.cookie(owner.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.total").value(expectedTotal))
                .andReturn().getResponse().getContentAsByteArray();
        assertThat(json.readTree(responseBody).at("/data/items").values())
                .extracting(row -> row.required("id").longValue())
                .containsExactlyInAnyOrder(expectedDocumentIds);
    }

    private AdminSession loginKnowledgeOwner() throws Exception {
        identity.close();
        identity = null;
        String password = "knowledge-tests-only-password";
        jdbc.update("UPDATE user_account SET username = 'knowledge-owner', password_hash = ?, status = ? WHERE id = ?",
                passwords.encode(password), AccountStatus.ENABLED.code(), account);
        return loginForKnowledge("knowledge-owner", password);
    }

    @Test
    void blogPropertiesCanRequestPurgeWhenIndexingIsDisabled() {
        BlogVo published = transition(create("knowledge-options", "Settings", "# Formal", false), BlogAction.PUBLISH);
        long id = documentId(published);
        KnowledgeSyncService.Claim build = sync.claim(1).claims().getFirst();
        sync.complete(build.queueId(), lease(build), 1);
        assertThat(readySequence(id)).isEqualTo(1L);
        blogs.saveProperties(published.id(), new BlogPropertiesRequest(published.revision(),
                requestId(), published.title(), published.summary(), published.slug(), List.of(), false,
                null, false, true));
        // 关闭 AI 索引后同一写事务立即作废检索授权，并把任务升级为彻底清理。
        assertThat(readySequence(id)).isNull();
        assertThat(jdbc.queryForObject("SELECT build_mode FROM knowledge_source_sync_queue WHERE source_id = ?",
                Integer.class, id)).isEqualTo(1);
        KnowledgeSyncService.Claim purge = sync.claim(1).claims().getFirst();
        assertThat(purge.action()).isEqualTo(KnowledgeSyncAction.PURGE.code());
        assertThat(decision(id, 1).authorized()).isFalse();
    }

    private AdminSession loginForKnowledge(String username, String password) throws Exception {
        MockHttpServletResponse response = mvc.perform(
                        post(AuthConstants.AUTH_SESSION_PATH).with(LoginTestClient.newClientAddress())
                        .header("Origin", "https://test.example")
                        .contentType("application/json")
                        .content(LoginTestClient.encryptedLoginBody(json, username, password)))
                .andExpect(status().isOk())
                .andReturn().getResponse();
        Cookie cookie = response.getCookie(AuthConstants.SESSION_COOKIE_NAME);
        assertThat(cookie).isNotNull();
        return new AdminSession(cookie, json.readTree(response.getContentAsString()).at("/data/csrfToken").asText());
    }

    private record AdminSession(
            Cookie cookie,

            String csrf) {}

    @Test
    void backfillAndReconcileFilterSourcesAndRecoverLegacyAndDriftedProjections() throws Exception {
        BlogVo draftBlog = create("sync-legacy", "Legacy", "# Legacy", false);
        long id = documentId(draftBlog);
        jdbc.update("UPDATE document_content SET stage = 1 WHERE document_id = ?", id);
        jdbc.update("UPDATE document SET publish_status = 1 WHERE id = ?", id);

        assertThat(sync.backfill(List.of(), false)).isEqualTo(new KnowledgeSyncService.Backfill(0, 0, 0));
        mvc.perform(post("/internal/v1/knowledge/sync/backfill")
                        .contentType("application/json")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .content("{\"dryRun\":true}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.enqueued").value(1));
        assertThat(sequence(id)).isNull();
        mvc.perform(post("/internal/v1/knowledge/sync/backfill")
                        .contentType("application/json")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .content("{\"sourceTypes\":[1],\"dryRun\":false}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.enqueued").value(1));
        assertThat(sync.backfill(null, false).skipped()).isEqualTo(1);
        assertThat(sequence(id)).isEqualTo(1);
        jdbc.update("UPDATE document_content SET title = 'External edit' WHERE document_id = ?", id);
        assertThat(decision(id, 1).authorized()).isFalse();
        assertThat(sync.reconcile(List.of(), List.of(id))).isEqualTo(new KnowledgeSyncService.Reconcile(0, 0, 0));
        assertThat(sequence(id)).isEqualTo(1);
        mvc.perform(post("/internal/v1/knowledge/sync/reconcile")
                        .contentType("application/json")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .content("{\"sourceTypes\":[1],\"sourceIds\":[%d]}".formatted(id)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.repaired").value(1));
        assertThat(sequence(id)).isEqualTo(2);
        assertThat(decision(id, 2).title()).isEqualTo("External edit");
    }

    @Test
    void internalHttpWrapsClaimsAndChecksBearerBeforeValidatingTheBody() throws Exception {
        transition(create("sync-http", "Formal", "# Formal", false), BlogAction.PUBLISH);
        mvc.perform(post("/internal/v1/knowledge/sync/claims")
                        .contentType("application/json")
                        .header("Authorization", "Bearer wrong")
                        .content("{}"))
                .andExpect(status().isUnauthorized())
                .andExpect(header().string("WWW-Authenticate", "Bearer"))
                .andExpect(jsonPath("$.code").value("UNAUTHORIZED"))
                .andExpect(jsonPath("$.details").isEmpty());
        mvc.perform(post("/internal/v1/knowledge/sync/claims")
                        .contentType("application/json")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .content("{\"workerId\":\"test-worker\",\"sourceTypes\":[2]}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"))
                .andExpect(jsonPath("$.details").isEmpty());
        mvc.perform(post("/internal/v1/knowledge/sync/claims")
                        .contentType("application/json")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .content("{\"workerId\":\"test-worker\",\"sourceTypes\":[1]}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value("OK"))
                .andExpect(jsonPath("$.data.claims[0].sourceType").value(1))
                .andExpect(jsonPath("$.data.claims[0].leaseUntil").isString())
                .andExpect(jsonPath("$.data.claims[0].projection.markdown").value("# Formal"));
    }

    @Test
    void internalHttpKeepsValidationNotFoundAndStaleLeaseStatuses() throws Exception {
        mvc.perform(post("/internal/v1/knowledge/sync/retry")
                        .contentType("application/json")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .content("{\"sourceType\":1,\"sourceId\":9223372036854775807}"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("SOURCE_NOT_QUEUED"))
                .andExpect(jsonPath("$.details").isEmpty());
        mvc.perform(get("/internal/v1/knowledge/sync/claims/0/projection")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .param("changeSeq", "1")
                        .param("leaseToken", UUID.randomUUID().toString()))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
        String projectionPath = "/internal/v1/knowledge/sync/claims/1/projection";
        for (MockHttpServletRequestBuilder invalidRequest : List.of(
                get(projectionPath),
                get(projectionPath).param("changeSeq", "1").param("leaseToken", "invalid"),
                post("/internal/v1/knowledge/sync/claims").contentType("application/json").content("{"))) {
            mvc.perform(invalidRequest.header("Authorization", "Bearer integration-knowledge-token"))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.code").value("INVALID_REQUEST"))
                    .andExpect(jsonPath("$.message").value("Invalid knowledge request"));
        }
        mvc.perform(get("/internal/v1/knowledge/sync/claims/9223372036854775807/projection")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .param("changeSeq", "1")
                        .param("leaseToken", UUID.randomUUID().toString()))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("LEASE_EXPIRED_OR_SUPERSEDED"))
                .andExpect(jsonPath("$.details").isEmpty());
    }

    @Test
    void internalHttpReturnsServiceUnavailableOnDatabaseFailure() throws Exception {
        jdbc.execute("ALTER TABLE knowledge_source_sync_queue RENAME TO unavailable_knowledge_queue");
        try {
            mvc.perform(post("/internal/v1/knowledge/sync/claims")
                            .contentType("application/json")
                            .header("Authorization", "Bearer integration-knowledge-token")
                            .content("{\"workerId\":\"test-worker\"}"))
                    .andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.code").value("KNOWLEDGE_UNAVAILABLE"))
                    .andExpect(jsonPath("$.message").value("Knowledge storage is temporarily unavailable"))
                    .andExpect(jsonPath("$.details").isEmpty());
        } finally {
            jdbc.execute("ALTER TABLE unavailable_knowledge_queue RENAME TO knowledge_source_sync_queue");
        }
    }

    @Test
    void completeHttpAcknowledgesReplayAndRejectsExpiredUnfinishedLease() throws Exception {
        BlogVo publishedBlog = transition(create("complete-http", "Formal", "# Body", false), BlogAction.PUBLISH);
        mvc.perform(post("/internal/v1/knowledge/sync/retry")
                        .contentType("application/json")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .content("{\"sourceType\":1,\"sourceId\":%d}".formatted(publishedBlog.documentId())))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("SOURCE_NOT_TERMINAL"))
                .andExpect(jsonPath("$.message").value("Knowledge source is not terminal"));

        KnowledgeSyncService.Claim buildClaim = sync.claim(1).claims().getFirst();
        mvc.perform(completeRequest(buildClaim, 0))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"))
                .andExpect(jsonPath("$.message")
                        .value("A build must report a positive chunk count; a cleanup must report zero"));
        mvc.perform(completeRequest(buildClaim, 1))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.alreadyApplied").value(false));
        mvc.perform(completeRequest(buildClaim, 1))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.alreadyApplied").value(true));

        transition(publishedBlog, BlogAction.UNPUBLISH);
        KnowledgeSyncService.Claim withdrawalClaim = sync.claim(1).claims().getFirst();
        mvc.perform(completeRequest(withdrawalClaim, 1))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"))
                .andExpect(jsonPath("$.message")
                        .value("A build must report a positive chunk count; a cleanup must report zero"));
        jdbc.update("UPDATE knowledge_source_sync_queue SET lease_until = now() - interval '1 second' WHERE id = ?",
                withdrawalClaim.queueId());
        mvc.perform(completeRequest(withdrawalClaim, 0))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("LEASE_EXPIRED_OR_SUPERSEDED"));
    }

    private MockHttpServletRequestBuilder completeRequest(
            KnowledgeSyncService.Claim claim, int chunkCount) {
        return post("/internal/v1/knowledge/sync/claims/{queueId}/complete", claim.queueId())
                .header("Authorization", "Bearer integration-knowledge-token")
                .contentType("application/json")
                .content("""
                        {"sourceType":%d,"sourceId":%d,"changeSeq":%d,"leaseToken":"%s","chunkCount":%d}
                        """.formatted(claim.sourceType(), claim.sourceId(), claim.changeSeq(), claim.leaseToken(),
                        chunkCount));
    }

    @Test
    void syncTracksPublicationAuthorizationAndCommittedSequence() {
        BlogVo draftBlog = create("sync-state", "First", "# First", true);
        long id = documentId(draftBlog);
        assertThat(publication(id)).isZero();
        assertThat(sequence(id)).isNull();
        BlogRevisionRequest publishRequest = new BlogRevisionRequest(draftBlog.revision(), requestId());
        BlogVo publishedBlog = blogs.transition(draftBlog.id(), publishRequest, BlogAction.PUBLISH);
        assertThat(publication(id)).isEqualTo(1);
        assertThat(sequence(id)).isEqualTo(1);
        blogs.transition(draftBlog.id(), publishRequest, BlogAction.PUBLISH);
        assertThat(sequence(id)).isEqualTo(1);

        BlogVo editedBlogDraft = edit(publishedBlog, "sync-state", "Second", "# Second", true);
        assertThat(sequence(id)).isEqualTo(1);
        assertThat(decision(id, 1).authorized()).isTrue();
        assertThat(decision(id, 1).slug()).isEqualTo("sync-state");
        KnowledgeSyncService.Claim leasedBuildClaim = sync.claim(1).claims().getFirst();
        assertThat(leasedBuildClaim.projection()).containsEntry("markdown", "# First");
        assertThat(leasedBuildClaim.projectionHash()).hasSize(64);
        BlogVo republishedBlog = transition(editedBlogDraft, BlogAction.PUBLISH);
        assertThat(sequence(id)).isEqualTo(2);
        assertThat(decision(id, 1).authorized()).isFalse();
        assertThat(decision(id, 2).title()).isEqualTo("Second");

        BlogVo unpublishedBlog = blogs.transition(republishedBlog.id(), new BlogRevisionRequest(republishedBlog.revision(),
                requestId(), null, null, true), BlogAction.UNPUBLISH);
        assertThat(publication(id)).isEqualTo(2);
        assertThat(decision(id, 2).authorized()).isFalse();
        KnowledgeSyncService.Claim withdrawalClaim = sync.claim(1).claims().getFirst();
        assertThat(withdrawalClaim.action()).isEqualTo(3);
        assertThat(withdrawalClaim.projection()).isNull();

        BlogVo restoredBlog = blogs.transition(unpublishedBlog.id(), new BlogRevisionRequest(unpublishedBlog.revision(),
                requestId(), 2, true, null), BlogAction.RESTORE);
        assertThat(blogs.list(new ContentListRequest("PUBLIC", 1, 12, null)).getItems()).isEmpty();
        assertThatThrownBy(() -> blogs.publicArticle("sync-state")).isInstanceOf(ApiException.class);
        assertThatThrownBy(() -> blogs.exportDocument(restoredBlog.id(), "PUBLIC")).isInstanceOf(ApiException.class);
        assertThat(decision(id, 4).authorized()).isTrue();
        assertThat(decision(id, 4).slug()).isNull();
        KnowledgeSyncService.Claim restoredBuild = sync.claim(1).claims().getFirst();
        sync.complete(restoredBuild.queueId(), lease(restoredBuild), 1);
        assertThat(readySequence(id)).isEqualTo(4L);
        BlogVo privateBlog = blogs.saveProperties(restoredBlog.id(), new BlogPropertiesRequest(restoredBlog.revision(),
                requestId(), "Second", "summary", "sync-state", List.of(), true, 3, true, null));
        assertThat(readySequence(id)).isNull();
        assertThat(decision(id, 4).authorized()).isFalse();
        assertThat(decision(id, 5).authorized()).isFalse();
        BlogVo unchangedPrivateBlog = blogs.saveProperties(privateBlog.id(), new BlogPropertiesRequest(privateBlog.revision(),
                requestId(), "Second", "summary", "sync-state", List.of(), true, 3, true, null));
        assertThat(unchangedPrivateBlog.revision()).isEqualTo(privateBlog.revision());
        assertThat(sequence(id)).isEqualTo(5);
    }

    @Test
    void revisionKeepsTheReadyVersionAuthorizedUntilTheNewBuildCompletes() throws Exception {
        BlogVo publishedBlog = transition(create("sync-ready", "First", "# First", true), BlogAction.PUBLISH);
        long id = documentId(publishedBlog);
        KnowledgeSyncService.Claim firstBuild = sync.claim(1).claims().getFirst();
        sync.complete(firstBuild.queueId(), lease(firstBuild), 2);
        assertThat(readySequence(id)).isEqualTo(1L);
        assertThat(decision(id, 1).authorized()).isTrue();

        BlogVo republishedBlog = transition(edit(publishedBlog, "sync-ready", "Second", "# Second", true),
                BlogAction.PUBLISH);
        assertThat(sequence(id)).isEqualTo(2);
        // 常规修订期间新向量尚未入库，旧生效版本继续可引用，改文不再出现检索空窗。
        assertThat(readySequence(id)).isEqualTo(1L);
        assertThat(decision(id, 1).authorized()).isTrue();
        // 授权沿用旧向量代际，标题仍取当前正式正文元数据，避免访客看到过期标题。
        assertThat(decision(id, 1).title()).isEqualTo("Second");
        assertThat(decision(id, 2).authorized()).isTrue();

        KnowledgeSyncService.Claim secondBuild = sync.claim(1).claims().getFirst();
        sync.complete(secondBuild.queueId(), lease(secondBuild), 2);
        // 构建完成即原子切换：旧版本立即失效，新版本立即生效。
        assertThat(readySequence(id)).isEqualTo(2L);
        assertThat(decision(id, 1).authorized()).isFalse();
        assertThat(decision(id, 2).authorized()).isTrue();
        assertThat(decision(id, 2).title()).isEqualTo("Second");

        BlogVo third = transition(edit(republishedBlog, "sync-ready", "Third", "# Third", true), BlogAction.PUBLISH);
        KnowledgeSyncService.Claim thirdBuild = sync.claim(1).claims().getFirst();
        sync.complete(thirdBuild.queueId(), lease(thirdBuild), 2);
        BlogVo fourth = transition(edit(third, "sync-ready", "Fourth", "# Fourth", true), BlogAction.PUBLISH);
        assertThat(readySequence(id)).isEqualTo(3L);
        assertThat(sequence(id)).isEqualTo(4L);
        mvc.perform(post("/internal/v1/knowledge/auth/validate")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .contentType("application/json")
                        .content("""
                                {"items":[
                                  {"sourceType":1,"sourceId":%1$d,"changeSeq":1},
                                  {"sourceType":1,"sourceId":%1$d,"changeSeq":2},
                                  {"sourceType":1,"sourceId":%1$d,"changeSeq":3},
                                  {"sourceType":1,"sourceId":%1$d,"changeSeq":4}
                                ]}
                                """.formatted(id)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.items[0].authorized").value(false))
                .andExpect(jsonPath("$.data.items[1].authorized").value(false))
                .andExpect(jsonPath("$.data.items[2].authorized").value(true))
                .andExpect(jsonPath("$.data.items[3].authorized").value(true));
        // 下架在同一写事务内作废生效版本，检索立即拒绝，不留下泄露窗口。
        blogs.transition(fourth.id(), new BlogRevisionRequest(fourth.revision(),
                requestId(), null, null, true), BlogAction.UNPUBLISH);
        assertThat(readySequence(id)).isNull();
        assertThat(decision(id, 3).authorized()).isFalse();
        assertThat(decision(id, 4).authorized()).isFalse();
        assertThat(jdbc.queryForObject(
                "SELECT action FROM knowledge_source_sync_queue WHERE source_type=1 AND source_id=?",
                Integer.class, id)).isEqualTo(KnowledgeSyncAction.PURGE.code());
    }

    @Test
    void siteCatalogServesOnlyCroppedPublicContentToInternalCallers() throws Exception {
        seedCatalogProfile();
        transition(create("catalog-public", "Catalog Public", "# Body", false), BlogAction.PUBLISH);
        BlogVo linkDraft = create("catalog-link", "Catalog Link Only", "# Body", false);
        BlogVo linkBlog = blogs.transition(linkDraft.id(), new BlogRevisionRequest(linkDraft.revision(), requestId(),
                DocumentVisibilityLevel.L2.code(), true, null), BlogAction.PUBLISH);
        BlogVo privateDraft = create("catalog-private", "Catalog Private", "# Body", false);
        blogs.transition(privateDraft.id(), new BlogRevisionRequest(privateDraft.revision(), requestId(),
                DocumentVisibilityLevel.L3.code(), true, null), BlogAction.PUBLISH);
        create("catalog-draft", "Catalog Draft", "# Body", false);
        BlogVo disabledDraft = create("catalog-disabled", "Catalog Disabled", "# Body", false);
        blogs.transition(disabledDraft.id(), new BlogRevisionRequest(disabledDraft.revision(), requestId(),
                DocumentVisibilityLevel.L1.code(), false, null), BlogAction.PUBLISH);
        assertThat(decision(documentId(linkBlog), 1).authorized()).isTrue();

        String path = "/internal/v1/knowledge/site-catalog";
        mvc.perform(get(path))
                .andExpect(status().isUnauthorized())
                .andExpect(header().string("WWW-Authenticate", "Bearer"));
        mvc.perform(get(path).header("Authorization", "Bearer wrong-token"))
                .andExpect(status().isUnauthorized());
        mvc.perform(get(path).header("Authorization", "Bearer integration-knowledge-token")
                        .header("Origin", "https://visitor.example"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value("FORBIDDEN"));
        byte[] body = mvc.perform(get(path).header("Authorization", "Bearer integration-knowledge-token"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value("OK"))
                .andReturn().getResponse().getContentAsByteArray();
        JsonNode catalog = json.readTree(body).at("/data");
        // L1 可索引标题在列；L2、L3、草稿和禁索引标题都不得出现。
        assertThat(catalog.at("/blogs").values())
                .extracting(row -> row.required("title").stringValue())
                .containsExactly("Catalog Public");
        assertThat(catalog.at("/blogs/0/tags").isArray()).isTrue();
        assertThat(catalog.at("/blogs/0/slug").stringValue()).isEqualTo("catalog-public");
        assertThat(catalog.at("/blogs/0/summary").stringValue()).isEqualTo("summary");
        assertThat(catalog.at("/profile/displayName").stringValue()).isEqualTo("公开站长");
        assertThat(catalog.at("/projects").isArray()).isTrue();
        assertThat(body).asString(StandardCharsets.UTF_8).doesNotContain("Catalog Link Only", "Catalog Private",
                "Catalog Draft", "Catalog Disabled", "# Body", "markdown");
    }

    @Test
    void rebuildReadsCurrentIndexableProjectionWithoutChangingTheQueue() throws Exception {
        BlogVo publishedBlog = transition(create("rebuild-public", "Rebuild Public", "# Formal body", false),
                BlogAction.PUBLISH);
        long sourceId = documentId(publishedBlog);
        long changeSeq = sequence(sourceId);
        create("rebuild-draft", "Never indexed", "# Draft body", false);
        String sources = "/internal/v1/knowledge/rebuild/sources";
        String bearer = "Bearer integration-knowledge-token";

        mvc.perform(get(sources))
                .andExpect(status().isUnauthorized());
        mvc.perform(get(sources + "/{sourceId}", sourceId).param("changeSeq", String.valueOf(changeSeq))
                        .header("Authorization", bearer).header("Origin", "https://visitor.example"))
                .andExpect(status().isForbidden());
        mvc.perform(get(sources).header("Authorization", bearer))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(1))
                .andExpect(jsonPath("$.data[0].sourceId").value(sourceId))
                .andExpect(jsonPath("$.data[0].changeSeq").value(changeSeq));
        mvc.perform(get(sources + "/{sourceId}", sourceId).param("changeSeq", String.valueOf(changeSeq))
                        .header("Authorization", bearer))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.projection.markdown").value("# Formal body"))
                .andExpect(jsonPath("$.data.projectionHash").isString());
        assertThat(sequence(sourceId)).isEqualTo(changeSeq);
        assertThat(decision(sourceId, changeSeq).readyChangeSeq()).isNull();

        transition(publishedBlog, BlogAction.UNPUBLISH);
        mvc.perform(get(sources).header("Authorization", bearer))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(0));
        mvc.perform(get(sources + "/{sourceId}", sourceId).param("changeSeq", String.valueOf(changeSeq))
                        .header("Authorization", bearer))
                .andExpect(status().isConflict());
    }

    @Test
    void catalogInvalidatesWhenDocumentServiceTakesLegacyArticleOfflineWithoutAQueueRow() {
        seedCatalogProfile();
        BlogVo legacyDraft = create("catalog-legacy", "Legacy article", "# Body", false);
        long id = documentId(legacyDraft);
        // 模拟 V20 回填的正式文章：公开状态和正文已存在，还没有知识同步任务。
        jdbc.update("UPDATE document SET publish_status = 1 WHERE id = ?", id);
        jdbc.update("UPDATE document_content SET stage = ? WHERE document_id = ?", ContentStage.PUBLISHED.code(), id);
        assertThat(sequence(id)).isNull();
        assertThat(siteCatalog.catalog().blogs()).extracting(PublicSiteCatalogSnapshot.BlogEntry::title)
                .containsExactly("Legacy article");

        new TransactionTemplate(transactions).executeWithoutResult(status ->
                documents.changePublication(id, DocumentPublishStatus.OFFLINE,
                        new DocumentPublicationOptions(null, null, false)));

        assertThat(sequence(id)).isNull();
        assertThat(siteCatalog.catalog().blogs()).isEmpty();
    }

    @Test
    void catalogInvalidatesWhenProjectIsPublishedAndTakenOffline() {
        seedCatalogProfile();
        taxonomyBootstrapService.initialize();
        long tagId = jdbc.queryForObject("SELECT id FROM tag WHERE slug = 'tech-java'", Long.class);
        String suffix = UUID.randomUUID().toString();
        String title = "Catalog Project " + suffix;
        ProjectEditorVo draft = projectService.create(new ProjectRequest(null, "catalog-" + suffix,
                title, "项目摘要", "本人贡献", null, null, List.of(tagId), List.of(), false, 0, null));
        assertThat(siteCatalog.catalog().projects()).extracting(PublicSiteCatalogSnapshot.ProjectEntry::title)
                .doesNotContain(title);

        ProjectEditorVo published = projectService.publish(draft.id(), new ProjectVersionRequest(draft.version()));
        assertThat(siteCatalog.catalog().projects()).extracting(PublicSiteCatalogSnapshot.ProjectEntry::title)
                .contains(title);

        projectService.unpublish(published.id(), new ProjectVersionRequest(published.version()));
        assertThat(siteCatalog.catalog().projects()).extracting(PublicSiteCatalogSnapshot.ProjectEntry::title)
                .doesNotContain(title);
    }

    @Test
    void catalogInvalidatesWhenSiteProfileIsSaved() {
        seedCatalogProfile();
        assertThat(siteCatalog.catalog().profile().displayName()).isEqualTo("公开站长");
        SiteProfileVo profile = siteProfileService.profile();
        siteProfileService.updateProfile(new UpdateProfileRequest("更新后的站长", "新简介",
                "站点介绍", null, null, profile.updatedAt()));
        assertThat(siteCatalog.catalog().profile().displayName()).isEqualTo("更新后的站长");
        assertThat(siteCatalog.catalog().profile().headline()).isEqualTo("新简介");
    }

    private void seedCatalogProfile() {
        jdbc.update("INSERT INTO site_config(display_name, headline, intro, updated_at) VALUES (?,?,?,now())",
                "公开站长", "一句话简介", "站点介绍");
        // 表清理由测试直接执行，通过真实写入口使上一用例预热的目录失效。
        SiteProfileVo profile = siteProfileService.profile();
        siteProfileService.updateProfile(new UpdateProfileRequest(profile.displayName(), profile.headline(),
                profile.intro(), null, null, profile.updatedAt()));
    }

    @Test
    void deleteOfflineEnqueuesPurgeAndUnauthorizedPublishNeverEnqueues() {
        BlogVo unindexedDraft = create("private-only", "Private", "# Private", false);
        long privateDocId = documentId(unindexedDraft);
        BlogVo publishedPrivateBlog = blogs.transition(unindexedDraft.id(), new BlogRevisionRequest(unindexedDraft.revision(),
                requestId(), 3, true, null), BlogAction.PUBLISH);
        assertThat(sequence(privateDocId)).isNull();
        BlogVo unpublishedPrivateBlog = transition(publishedPrivateBlog, BlogAction.UNPUBLISH);
        assertThat(sequence(privateDocId)).isNull();
        blogs.delete(unpublishedPrivateBlog.id(), new BlogRevisionRequest(unpublishedPrivateBlog.revision(), requestId()));
        assertThat(sequence(privateDocId)).isNull();

        BlogVo publishedPublicBlog = transition(create("delete-purge", "DeleteMe", "# Body", false), BlogAction.PUBLISH);
        long normalDocId = documentId(publishedPublicBlog);
        assertThat(sequence(normalDocId)).isEqualTo(1);
        BlogVo unpublishedPublicBlog = transition(publishedPublicBlog, BlogAction.UNPUBLISH);
        assertThat(sequence(normalDocId)).isEqualTo(2);
        assertThat(jdbc.queryForObject(
                "SELECT action FROM knowledge_source_sync_queue WHERE source_type=1 AND source_id=?",
                Integer.class, normalDocId)).isEqualTo(2);
        // 已下架状态下调整 L2/AI 开关仍未授权，不应重复推进 withdraw 序号。
        BlogVo unchangedUnpublishedBlog = blogs.saveProperties(unpublishedPublicBlog.id(), new BlogPropertiesRequest(unpublishedPublicBlog.revision(),
                requestId(), unpublishedPublicBlog.title(), unpublishedPublicBlog.summary(), "delete-purge", List.of(), false, 2, false, null));
        assertThat(sequence(normalDocId)).isEqualTo(2);
        blogs.delete(unchangedUnpublishedBlog.id(), new BlogRevisionRequest(unchangedUnpublishedBlog.revision(), requestId()));
        assertThat(sequence(normalDocId)).isEqualTo(3);
        assertThat(jdbc.queryForObject(
                "SELECT action FROM knowledge_source_sync_queue WHERE source_type=1 AND source_id=?",
                Integer.class, normalDocId)).isEqualTo(3);
        assertThat(decision(normalDocId, 3).authorized()).isFalse();
        KnowledgeSyncService.Claim purgeClaim = sync.claim(1).claims().getFirst();
        assertThat(purgeClaim.action()).isEqualTo(KnowledgeSyncAction.PURGE.code());
        assertThat(sync.complete(purgeClaim.queueId(), lease(purgeClaim), 0)).isFalse();
        assertThat(sequence(normalDocId)).isNull();
        assertThat(sync.reconcile(null, List.of(normalDocId)).repaired()).isZero();
        assertThat(sequence(normalDocId)).isNull();
    }

    @Test
    void unpublishedDocumentWithdrawsItsPreviouslyPublishedIndex() {
        BlogVo publishedBlog = transition(create("withdraw-unpublished", "Formal", "# Body", false), BlogAction.PUBLISH);
        long id = documentId(publishedBlog);
        assertThat(decision(id, 1).authorized()).isTrue();

        new TransactionTemplate(transactions).executeWithoutResult(status ->
                documents.changePublication(id, DocumentPublishStatus.UNPUBLISHED,
                        new DocumentPublicationOptions(null, null, false)));

        assertThat(decision(id, 1).authorized()).isFalse();
        KnowledgeSyncService.Claim withdrawalClaim = sync.claim(1).claims().getFirst();
        assertThat(withdrawalClaim.sourceId()).isEqualTo(id);
        assertThat(withdrawalClaim.action()).isEqualTo(KnowledgeSyncAction.WITHDRAW.code());
        assertThat(withdrawalClaim.changeSeq()).isEqualTo(2);
    }

    @Test
    void separateAuthorizationInstanceReadsCommittedDowngradeAndWithdrawalWithoutLocalEvent() {
        BlogVo publishedBlog = transition(create("separate-auth-instance", "Formal", "# Body", false), BlogAction.PUBLISH);
        long id = documentId(publishedBlog);
        // 手动创建第二个实例，模拟它没有收到当前 Spring 实例中的来源变更事件。
        DocumentAuthSnapshot otherInstance = new DocumentAuthSnapshot(
                knowledgeQueueMapper, documentKnowledgeSource, blogKnowledgeSource, transactions);
        List<DocumentAuthSnapshot.Candidate> original = List.of(new DocumentAuthSnapshot.Candidate(1, id, 1));
        assertThat(otherInstance.validate(original).getFirst().slug()).isEqualTo("separate-auth-instance");

        blogs.saveProperties(publishedBlog.id(), new BlogPropertiesRequest(publishedBlog.revision(), requestId(),
                "Formal", null, "separate-auth-instance", List.of(), false, 2, true, null));
        assertThat(otherInstance.validate(original).getFirst().authorized()).isFalse();
        List<DocumentAuthSnapshot.Candidate> downgraded = List.of(new DocumentAuthSnapshot.Candidate(1, id, 2));
        DocumentAuthSnapshot.Decision background = otherInstance.validate(downgraded).getFirst();
        assertThat(background.authorized()).isTrue();
        assertThat(background.slug()).isNull();

        new TransactionTemplate(transactions).executeWithoutResult(status ->
                documents.changePublication(id, DocumentPublishStatus.UNPUBLISHED,
                        new DocumentPublicationOptions(null, null, false)));
        DocumentAuthSnapshot.Decision withdrawn = otherInstance.validate(downgraded).getFirst();
        assertThat(withdrawn.authorized()).isFalse();
        assertThat(withdrawn.slug()).isNull();
    }

    @Test
    void completedPurgePreservesSequenceUntilTheDocumentIsPermanentlyDeleted() {
        BlogVo publishedBlog = transition(create("reversible-purge", "Formal", "# Body", false), BlogAction.PUBLISH);
        long id = documentId(publishedBlog);
        BlogVo unpublishedBlog = blogs.transition(publishedBlog.id(), new BlogRevisionRequest(publishedBlog.revision(), requestId(),
                null, null, true), BlogAction.UNPUBLISH);
        KnowledgeSyncService.Claim purgeClaim = sync.claim(1).claims().getFirst();
        assertThat(purgeClaim.action()).isEqualTo(KnowledgeSyncAction.PURGE.code());
        sync.complete(purgeClaim.queueId(), lease(purgeClaim), 0);
        assertThat(sync.complete(purgeClaim.queueId(), lease(purgeClaim), 0)).isTrue();
        assertThat(sequence(id)).isEqualTo(purgeClaim.changeSeq());
        assertThat(sync.reconcile(null, List.of(id)).repaired()).isZero();

        BlogVo restoredBlog = transition(unpublishedBlog, BlogAction.RESTORE);
        KnowledgeSyncService.Claim buildClaim = sync.claim(1).claims().getFirst();
        assertThat(buildClaim.action()).isEqualTo(KnowledgeSyncAction.BUILD.code());
        assertThat(buildClaim.changeSeq()).isGreaterThan(purgeClaim.changeSeq());

        BlogVo unpublishedAgainBlog = blogs.transition(restoredBlog.id(), new BlogRevisionRequest(restoredBlog.revision(), requestId(),
                null, null, true), BlogAction.UNPUBLISH);
        KnowledgeSyncService.Claim finalPurgeClaim = sync.claim(1).claims().getFirst();
        sync.complete(finalPurgeClaim.queueId(), lease(finalPurgeClaim), 0);
        blogs.delete(unpublishedAgainBlog.id(), new BlogRevisionRequest(unpublishedAgainBlog.revision(), requestId()));
        assertThat(sequence(id)).isNull();
    }

    @Test
    void claimLimitOneDoesNotStarveReadyTaskBehindInvalidOrSkippedRow() {
        BlogVo firstPublishedBlog = transition(create("claim-skip-1", "Skip1", "# Body1", false), BlogAction.PUBLISH);
        BlogVo secondPublishedBlog = transition(create("claim-skip-2", "Skip2", "# Body2", false), BlogAction.PUBLISH);
        long firstDocId = documentId(firstPublishedBlog);
        long secondDocId = documentId(secondPublishedBlog);
        // 让先到期的任务指纹失配（将被标终态），验证 limit=1 仍能当次领到后面的就绪任务。
        jdbc.update("""
                UPDATE knowledge_source_sync_queue
                SET projection_hash = decode(repeat('00', 32), 'hex'), due_at = now() - interval '10 seconds'
                WHERE source_type = 1 AND source_id = ?
                """, firstDocId);
        jdbc.update("""
                UPDATE knowledge_source_sync_queue
                SET due_at = now() - interval '5 seconds'
                WHERE source_type = 1 AND source_id = ?
                """, secondDocId);
        List<KnowledgeSyncService.Claim> queuedClaims = sync.claim(1).claims();
        assertThat(queuedClaims).hasSize(1);
        assertThat(queuedClaims.getFirst().sourceId()).isEqualTo(secondDocId);
        assertThat(jdbc.queryForObject(
                "SELECT status FROM knowledge_source_sync_queue WHERE source_type=1 AND source_id=?",
                Integer.class, firstDocId)).isEqualTo(4);
    }

    @Test
    void rollbackOfPublishedStateRollsBackQueueAndPreservesCachedAuthorization() {
        BlogVo publishedBlog = transition(create("sync-rollback", "Formal", "# Formal", true), BlogAction.PUBLISH);
        long id = documentId(publishedBlog);
        assertThat(decision(id, 1).authorized()).isTrue();
        new TransactionTemplate(transactions).executeWithoutResult(status -> {
            blogs.transition(publishedBlog.id(), new BlogRevisionRequest(publishedBlog.revision(), requestId()),
                    BlogAction.UNPUBLISH);
            assertThat(sequence(id)).isEqualTo(2);
            status.setRollbackOnly();
        });
        assertThat(publication(id)).isEqualTo(1);
        assertThat(sequence(id)).isEqualTo(1);
        assertThat(decision(id, 1).authorized()).isTrue();
    }


    @Test
    void concurrentFormalAuthorizationChangesEachAdvanceSequence() throws Exception {
        BlogVo publishedBlog = transition(create("sync-concurrent", "Formal", "# Formal", false), BlogAction.PUBLISH);
        long id = documentId(publishedBlog);
        TransactionTemplate publicationTransaction = new TransactionTemplate(transactions);
        try (ExecutorService publicationExecutor = Executors.newFixedThreadPool(2)) {
            CountDownLatch publicationStart = new CountDownLatch(1);
            List<Future<Integer>> publicationWrites = IntStream.of(2, 3)
                    .mapToObj(level -> publicationExecutor.submit(() -> {
                        assertThat(publicationStart.await(10, TimeUnit.SECONDS)).isTrue();
                        publicationTransaction.executeWithoutResult(status -> documents.changePublication(id, null,
                                new DocumentPublicationOptions(level, null, false)));
                        return level;
                    }))
                    .toList();
            publicationStart.countDown();
            for (Future<Integer> publicationWrite : publicationWrites) {
                publicationWrite.get(10, TimeUnit.SECONDS);
            }
        }
        assertThat(sequence(id)).isEqualTo(3);
    }

    @Test
    void v20BackfillsPublicationAndV21RestrictsQueueToDocuments() {
        String schema = "v20_" + UUID.randomUUID().toString().replace("-", "");
        org.flywaydb.core.Flyway.configure().dataSource(dataSource)
                .schemas(schema).locations("classpath:db/postgresql").target("19").load().migrate();
        jdbc.execute("INSERT INTO " + schema + """
                .document(id, owner_id, origin_type, revision, created_at, updated_at)
                VALUES (1,1,1,1,now(),now()), (2,1,1,1,now(),now()), (3,1,1,1,now(),now())
                """);
        jdbc.execute("INSERT INTO " + schema + """
                .blog_post(document_id, slug, status, allow_visitor_download, created_at, updated_at)
                VALUES (1,'unpublished',0,0,now(),now()), (2,'published',1,0,now(),now()),
                       (3,'offline',0,0,now(),now())
                """);
        jdbc.execute("INSERT INTO " + schema + """
                .document_content(document_id, stage, content, reading_time_minutes, updated_by, created_at, updated_at)
                VALUES (1,0,'draft',1,1,now(),now()), (2,1,'published body',1,1,now(),now()),
                       (3,1,'offline body',1,1,now(),now())
                """);
        org.flywaydb.core.Flyway.configure().dataSource(dataSource)
                .schemas(schema).locations("classpath:db/postgresql").target("20").load().migrate();
        assertThat(jdbc.queryForList("SELECT publish_status FROM " + schema + ".document ORDER BY id", Integer.class))
                .containsExactly(0, 1, 2);
        assertThat(jdbc.queryForList("SELECT content FROM " + schema + ".document_content ORDER BY document_id", String.class))
                .containsExactly("draft", "published body", "offline body");
        assertThat(jdbc.queryForObject("""
                SELECT count(*) FROM information_schema.columns
                WHERE table_schema = ? AND table_name = 'blog_post' AND column_name = 'status'
                """, Integer.class, schema)).isZero();

        String insertQueue = "INSERT INTO " + schema + """
                .knowledge_source_sync_queue(source_type, source_id, change_seq, action, build_mode, status, due_at)
                VALUES (?, 1, 1, 2, 1, 0, now())
                """;
        assertThat(jdbc.update(insertQueue, 1)).isEqualTo(1);
        assertThat(jdbc.update(insertQueue, 2)).isEqualTo(1);

        Flyway latestMigration = Flyway.configure().dataSource(dataSource)
                .schemas(schema).locations("classpath:db/postgresql").load();
        latestMigration.migrate();
        latestMigration.validate();
        assertThat(jdbc.queryForList("SELECT source_type FROM " + schema + ".knowledge_source_sync_queue",
                Integer.class)).containsExactly(1);
        assertThatThrownBy(() -> jdbc.update(insertQueue, 2))
                .isInstanceOf(DataIntegrityViolationException.class);
    }

    @Test
    void v23MigratesReadyBuildsAndReleasesLegacyDeferredAndExhaustedTasks() {
        String schema = "v23_" + UUID.randomUUID().toString().replace("-", "");
        Flyway.configure().dataSource(dataSource).schemas(schema)
                .locations("classpath:db/postgresql").target("22").load().migrate();
        String queue = schema + ".knowledge_source_sync_queue";
        jdbc.update("""
                INSERT INTO %s (source_type, source_id, change_seq, projection_hash, action, build_mode,
                    status, due_at, attempt_count, last_error)
                VALUES
                    (1, 1, 7, decode(repeat('a1', 32), 'hex'), 1, 1, 3, now(), 1, NULL),
                    (1, 2, 1, decode(repeat('a1', 32), 'hex'), 1, 2, 0, now() + interval '1 day', 0, NULL),
                    (1, 3, 1, decode(repeat('a1', 32), 'hex'), 1, 2, 2, now() + interval '1 day', 2, 1),
                    (1, 4, 1, decode(repeat('a1', 32), 'hex'), 1, 1, 4, now() + interval '1 day', 5, 2),
                    (1, 5, 1, decode(repeat('a1', 32), 'hex'), 1, 1, 4, now() + interval '1 day', 5, 3),
                    (1, 6, 2, NULL, 2, 1, 3, now(), 1, NULL),
                    (1, 7, 1, decode(repeat('a1', 32), 'hex'), 1, 1, 4, now() + interval '1 day', 5, NULL)
                """.formatted(queue));

        Flyway flyway = Flyway.configure().dataSource(dataSource).schemas(schema)
                .locations("classpath:db/postgresql").load();
        flyway.migrate();
        flyway.validate();

        assertThat(jdbc.queryForList("SELECT ready_change_seq FROM " + queue + " ORDER BY source_id", Long.class))
                .containsExactly(7L, null, null, null, null, null, null);
        assertThat(jdbc.queryForList("SELECT status FROM " + queue + " ORDER BY source_id", Integer.class))
                .containsExactly(3, 0, 2, 2, 4, 3, 2);
        assertThat(jdbc.queryForList("SELECT DISTINCT build_mode FROM " + queue, Integer.class)).containsExactly(1);
        assertThat(jdbc.queryForList("SELECT source_id FROM " + queue + " WHERE due_at > now()", Long.class))
                .containsExactly(5L);
        assertThat(jdbc.update("UPDATE " + queue + " SET attempt_count = 8 WHERE source_id = 4")).isOne();
        assertThatThrownBy(() -> jdbc.update("UPDATE " + queue + " SET attempt_count = -1 WHERE source_id = 4"))
                .isInstanceOf(DataIntegrityViolationException.class);
    }

    @Test
    void expiredTokenIsRejectedAndTransientFailuresKeepRetryingAfterTheAttemptLimit() {
        BlogVo publishedBlog = transition(create("sync-leases", "Formal", "# Formal", true), BlogAction.PUBLISH);
        KnowledgeSyncService.Claims initialBatch = sync.claim(1);
        KnowledgeSyncService.Claim initialClaim = initialBatch.claims().getFirst();
        assertThat(initialBatch.nextDueAt()).isEqualTo(initialClaim.leaseUntil());
        jdbc.update("UPDATE knowledge_source_sync_queue SET lease_until = now() - interval '1 second' WHERE id = ?",
                initialClaim.queueId());
        KnowledgeSyncService.Lease expiredLease = lease(initialClaim);
        assertThatThrownBy(() -> sync.renew(initialClaim.queueId(), expiredLease))
                .isInstanceOfSatisfying(LeaseExpiredException.class, e -> assertThat(e.code()).isEqualTo(ApiErrorCode.LEASE_EXPIRED_OR_SUPERSEDED));
        assertThatThrownBy(() -> sync.complete(initialClaim.queueId(), expiredLease, null))
                .isInstanceOfSatisfying(LeaseExpiredException.class, e -> assertThat(e.code()).isEqualTo(ApiErrorCode.LEASE_EXPIRED_OR_SUPERSEDED));
        assertThat(sync.claim(1).claims()).isEmpty();
        // 瞬时故障不再因尝试次数耗尽而终止；第 6 次失败仍排队，只是转入长冷却。
        for (int attempt = 2; attempt <= 6; attempt++) {
            jdbc.update("UPDATE knowledge_source_sync_queue SET due_at = now() - interval '1 second' WHERE id = ?",
                    initialClaim.queueId());
            KnowledgeSyncService.Claim replacementClaim = sync.claim(1).claims().getFirst();
            assertThat(replacementClaim.attemptCount()).isEqualTo(attempt);
            assertThat(replacementClaim.leaseToken()).isNotEqualTo(initialClaim.leaseToken());
            assertThat(sync.fail(replacementClaim.queueId(), lease(replacementClaim), 1, false).status())
                    .isEqualTo("retryScheduled");
        }
        assertThat(jdbc.queryForObject("SELECT attempt_count FROM knowledge_source_sync_queue WHERE id = ?",
                Integer.class, initialClaim.queueId())).isEqualTo(6);
        java.time.Duration cooldown = java.time.Duration.between(Instant.now(), jdbc.queryForObject(
                "SELECT due_at FROM knowledge_source_sync_queue WHERE id = ?",
                java.time.OffsetDateTime.class, initialClaim.queueId()).toInstant());
        assertThat(cooldown).isBetween(java.time.Duration.ofMinutes(14), java.time.Duration.ofMinutes(21));
        // 冷却到期后仍可正常领取，证明超过上限的尝试次数不会撞上检查约束或卡在终止态。
        jdbc.update("UPDATE knowledge_source_sync_queue SET due_at = now() - interval '1 second' WHERE id = ?",
                initialClaim.queueId());
        KnowledgeSyncService.Claim selfHealedClaim = sync.claim(1).claims().getFirst();
        assertThat(selfHealedClaim.attemptCount()).isEqualTo(7);
        sync.complete(selfHealedClaim.queueId(), lease(selfHealedClaim), null);
        KnowledgeSyncService.Claims finalBatch = sync.claim(1);
        assertThat(finalBatch.claims()).isEmpty();
        assertThat(finalBatch.nextDueAt()).isNull();
    }

    @Test
    void manualRetryImmediatelyRequeuesLongCooldown() throws Exception {
        BlogVo published = transition(create("sync-retry-cooldown", "Formal", "# Formal", true), BlogAction.PUBLISH);
        long id = documentId(published);
        jdbc.update("UPDATE knowledge_source_sync_queue SET attempt_count = 4 WHERE source_id = ?", id);
        KnowledgeSyncService.Claim claim = sync.claim(1).claims().getFirst();
        KnowledgeSyncService.Failure failure = sync.fail(claim.queueId(), lease(claim), KnowledgeSyncError.VENDOR.code(), false);
        assertThat(failure.attemptCount()).isEqualTo(5);
        assertThat(failure.dueAt()).isAfter(Instant.now().plusSeconds(14 * 60));
        assertThat(sync.claim(1).claims()).isEmpty();

        mvc.perform(post("/internal/v1/knowledge/sync/retry")
                        .header("Authorization", "Bearer integration-knowledge-token")
                        .contentType("application/json")
                        .content("""
                                {"sourceType":1,"sourceId":%d}
                                """.formatted(id)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value(0))
                .andExpect(jsonPath("$.data.changeSeq").value(claim.changeSeq()));

        KnowledgeSyncService.Claim retried = sync.claim(1).claims().getFirst();
        assertThat(retried.attemptCount()).isOne();
        assertThat(retried.changeSeq()).isEqualTo(claim.changeSeq());
    }

    @Test
    void manualRetryResetsOneTerminalProjectionFailure() {
        BlogVo publishedBlog = transition(create("sync-retry-terminal", "Formal", "# Formal", true), BlogAction.PUBLISH);
        long id = documentId(publishedBlog);
        KnowledgeSyncService.Claim claim = sync.claim(1).claims().getFirst();
        assertThat(sync.fail(claim.queueId(), lease(claim), KnowledgeSyncError.PROJECTION.code(), false).status())
                .isEqualTo("terminal");
        assertThat(sync.claim(1).claims()).isEmpty();
        // 投影失效属于必须终止的确定性失败，由站长明确重试后才重新排入队列。
        assertThat(sync.retry(id).changeSeq()).isEqualTo(claim.changeSeq());
        KnowledgeSyncService.Claim retriedClaim = sync.claim(1).claims().getFirst();
        assertThat(retriedClaim.attemptCount()).isEqualTo(1);
        assertThat(sync.complete(retriedClaim.queueId(), lease(retriedClaim), null)).isFalse();
    }

    private KnowledgeSyncService.Lease lease(KnowledgeSyncService.Claim claim) {
        return new KnowledgeSyncService.Lease(claim.sourceType(), claim.sourceId(), claim.changeSeq(),
                UUID.fromString(claim.leaseToken()));
    }

    private DocumentAuthSnapshot.Decision decision(long id, long seq) {
        return authorization.validate(List.of(new DocumentAuthSnapshot.Candidate(1, id, seq))).getFirst();
    }

    private long documentId(BlogVo blog) {
        return jdbc.queryForObject("SELECT document_id FROM blog_post WHERE id = ?", Long.class, blog.id());
    }

    private int publication(long id) {
        return jdbc.queryForObject("SELECT publish_status FROM document WHERE id = ?", Integer.class, id);
    }

    private Long sequence(long id) {
        return jdbc.query("SELECT change_seq FROM knowledge_source_sync_queue WHERE source_type=1 AND source_id=?",
                (rows, index) -> rows.getLong(1), id).stream().findFirst().orElse(null);
    }

    private Long readySequence(long id) {
        return jdbc.queryForObject(
                "SELECT ready_change_seq FROM knowledge_source_sync_queue WHERE source_type=1 AND source_id=?",
                Long.class, id);
    }

    @Test
    void markdownDialectSurvivesDatabaseSavePublishAndPublicProjection() throws Exception {
        String markdown = "# 原文\r\n\r\n| 左 | 右 |\r\n| :--- | ---: |\r\n| ~~旧~~ | 新 |\r\n\r\n"
                + "- [x] 完成\r\n- [ ] 待办\r\n\r\n```java [Example.java]\r\n"
                + "<script>alert(1)</script> List<String> Promise<void> Ref<Blog>\r\n"
                + "const token = 1; String password = x; boolean auth = true; if (a<b && c>d) {}\r\n"
                + "// /usr/local/bin/example\r\n```\r\n\r\n普通路径 /tmp/example `asset://999` `<template>`\r\n"
                + "$a^2+b^2=c^2$ 与 $x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}$\r\n\r\n"
                + "$$\r\n\\int_0^1 x^2\\,dx=\\frac{1}{3}\r\n$$\r\n\r\n"
                + "$$\r\n\\sum_{k=1}^{n}k=\\frac{n(n+1)}{2}\r\n$$\r\n\r\n"
                + "$$\r\nA=\\begin{pmatrix}\r\n1 & 2 \\\\\r\n3 & 4\r\n\\end{pmatrix}\r\n$$\r\n\r\n"
                + "$$\r\n\\begin{aligned}\r\nf(x) &= x^2+2x+1 \\\\\r\n &= (x+1)^2\r\n\\end{aligned}\r\n$$\r\n";
        var draft = create("dialect-test", "原文", markdown, false);
        assertThat(draft.content()).isEqualTo(markdown);
        assertThat(draft.resources()).isEmpty();
        var published = transition(draft, BlogAction.PUBLISH);
        var publicArticle = blogs.publicArticle("dialect-test");
        assertThat(publicArticle.content()).isEqualTo(markdown);
        assertThat(new com.fasterxml.jackson.databind.ObjectMapper().findAndRegisterModules()
                .valueToTree(publicArticle).has("html")).isFalse();
        assertThat(blogs.publicArticle("dialect-test").content()).isEqualTo(markdown);
    }

    @Test
    void draftAndPublishedSnapshotsStayIndependentAndStaleWritesConflict() {
        var draft = create("snapshot-test", "First", "# First", true);
        assertThat(blogs.list(new ContentListRequest("PUBLIC", 1, 12, null)).getItems()).noneMatch(b -> b.id() == draft.id());
        var published = transition(draft, BlogAction.PUBLISH);
        var edited =
                edit(published, "snapshot-test", "Second", "# Second", true);
        assertThat(blogs.publicArticle("snapshot-test").title()).isEqualTo("First");
        assertThat(blogs.publicArticle("snapshot-test").content()).isEqualTo("# First");
        assertThat(blogs.get(edited.id()).content()).isEqualTo("# Second");
        assertThat(edited.title()).isEqualTo("Second");
        assertThatThrownBy(
                        () ->
                                edit(published, "snapshot-test", "Stale", "stale", true))
                .isInstanceOfSatisfying(
                        ApiException.class,
                        e -> assertThat(e.code()).isEqualTo(ApiErrorCode.DOCUMENT_REVISION_CONFLICT));
        var republished = transition(edited, BlogAction.PUBLISH);
        assertThat(blogs.publicArticle("snapshot-test").title()).isEqualTo("Second");
        assertThat(blogs.publicArticle("snapshot-test").content()).isEqualTo("# Second");
        assertThatThrownBy(
                        () ->
                                edit(republished, "renamed", "Second", "# Second", true))
                .isInstanceOf(ApiException.class);
        var unpublished = transition(republished, BlogAction.UNPUBLISH);
        assertThatThrownBy(() -> blogs.publicArticle("snapshot-test"))
                .isInstanceOfSatisfying(
                        ApiException.class,
                        e -> assertThat(e.code()).isEqualTo(ApiErrorCode.NOT_FOUND));

        var unpublishedDraft = edit(unpublished, "snapshot-test", "Third", "# Third", true);
        var restored = transition(unpublishedDraft, BlogAction.RESTORE);
        assertThat(restored.hasDraft()).isTrue();
        assertThat(blogs.publicArticle("snapshot-test").content()).isEqualTo("# Second");
        assertThat(blogs.get(restored.id()).content()).isEqualTo("# Third");
    }

    @Test
    void unresolvedImportSavesDraftButCannotPublishAndDoesNotStoreOriginalFile() {
        var draft =
                blogs.importDocument(
                        new MockMultipartFile(
                                "file",
                                "article.md",
                                "text/markdown",
                                "# Imported\n![missing](missing.png)"
                                        .getBytes(StandardCharsets.UTF_8)),
                        List.of(),
                        false, List.of(), requestId());
        assertThat(draft.resources()).hasSize(1);
        assertThat(draft.resources().getFirst().status()).isEqualTo(ResourceStatus.INVALID);
        var edited =
                edit(draft, "missing-resource", "Imported", draft.content(), true);
        assertThatThrownBy(() -> transition(edited, BlogAction.PUBLISH))
                .isInstanceOf(ApiException.class);
        assertThat(blogs.get(draft.id()).revision()).isEqualTo(edited.revision());
        assertThat(objects).isEmpty();
    }

    @Test
    void importedImagesAndAttachmentsShareAssetsAndZipContainsOfflineRelativeFiles()
            throws Exception {
        var draft =
                blogs.importDocument(
                        new MockMultipartFile(
                                "file",
                                "article.md",
                                "text/markdown",
                                "# Resources\n![图](images/a.png)\n[附件](report.txt)"
                                        .getBytes(StandardCharsets.UTF_8)),
                        List.of(
                                new MockMultipartFile(
                                        "resources", "images/a.png", "image/png", png()),
                                new MockMultipartFile(
                                        "resources",
                                        "report.txt",
                                        "text/plain",
                                        "attachment".getBytes(StandardCharsets.UTF_8))),
                        false, List.of(), requestId());
        assertThat(draft.resources())
                .hasSize(2)
                .allSatisfy(r -> assertThat(r.status()).isEqualTo(ResourceStatus.READY));
        assertThat(objects).hasSize(2);
        assertThat(draft.content()).contains("resource://").doesNotContain("oss.example");
        assertThat(draft.resources()).allSatisfy(r -> assertThat(r.resourceUrl()).startsWith("/api/v1/media/private/"));
        var doc = blogs.exportDocument(draft.id(), "MANAGE").document();
        var plan = exports.prepare(doc, true, true);
        assertThat(plan.filename()).endsWith(".zip");
        var output = new ByteArrayOutputStream();
        plan.writer().write(output);
        Map<String, byte[]> entries = new HashMap<>();
        try (var zip =
                new ZipInputStream(
                        new ByteArrayInputStream(output.toByteArray()), StandardCharsets.UTF_8)) {
            java.util.zip.ZipEntry e;
            while ((e = zip.getNextEntry()) != null) entries.put(e.getName(), zip.readAllBytes());
        }
        assertThat(entries).hasSize(3);
        String md =
                new String(
                        entries.entrySet().stream()
                                .filter(e -> e.getKey().endsWith(".md"))
                                .findFirst()
                                .orElseThrow()
                                .getValue(),
                        StandardCharsets.UTF_8);
        assertThat(md).contains("resources/").doesNotContain("https://oss.example", "resource://");
        assertThat(
                        entries.entrySet().stream()
                                .filter(e -> e.getKey().endsWith("report.txt"))
                                .findFirst()
                                .orElseThrow()
                                .getValue())
                .isEqualTo("attachment".getBytes(StandardCharsets.UTF_8));
        var bodyOnly = exports.prepare(doc, false, true);
        assertThat(bodyOnly.filename()).endsWith(".md");
        output.reset();
        bodyOnly.writer().write(output);
        assertThat(output.toString(StandardCharsets.UTF_8)).contains("https://example.test/api/v1/media/private/");
        var edited = edit(draft, "resource-snapshot", "Resources", draft.content(), true);
        var published = transition(edited, BlogAction.PUBLISH);
        var exported = blogs.exportDocument(published.id(), "PUBLIC").document();
        output.reset();
        exports.prepare(exported, false, false).writer().write(output);
        assertThat(output.toString(StandardCharsets.UTF_8)).contains("https://example.test/api/v1/media/public/")
                .doesNotContain("resource://", "asset://", "report.txt");
        output.reset();
        exports.prepare(exported, true, false).writer().write(output);
        try (var archive = new ZipInputStream(new ByteArrayInputStream(output.toByteArray()))) {
            assertThat(archive.getNextEntry().getName()).isEqualTo("article.md");
            assertThat(new String(archive.readAllBytes(), StandardCharsets.UTF_8))
                    .contains("assets/0001.", "assets/0002.").doesNotContain("resource://", "report.txt");
            assertThat(archive.getNextEntry().getName()).startsWith("assets/0001.");
            assertThat(archive.getNextEntry().getName()).startsWith("assets/0002.");
            assertThat(archive.getNextEntry()).isNull();
        }
        mvc.perform(get("/api/v1/blogs/{id}", published.id()).param("view", "PUBLIC"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.resources").doesNotExist());
        mvc.perform(get("/api/v1/blogs/{id}", published.id())).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.resources").doesNotExist())
                .andExpect(jsonPath("$.data.content").value(blogs.publicArticle("resource-snapshot").content()));
        mvc.perform(get("/api/v1/blogs/{id}/export", published.id())).andExpect(status().isOk())
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.request().asyncStarted());
        var privateDraft = edit(published, "resource-snapshot", "Private draft", "# No resources", true);
        assertThat(privateDraft.resources()).isEmpty();
        var publicArticle = blogs.publicArticle("resource-snapshot");
        assertThat(publicArticle.content()).contains("/api/v1/media/public/")
                .doesNotContain("Signature=", "resource://", "asset://");
        transition(privateDraft, BlogAction.UNPUBLISH);
        mvc.perform(get("/api/v1/blogs/by-slug/resource-snapshot"))
                .andExpect(status().isNotFound()).andExpect(header().doesNotExist("ETag"));
        clearInvocations(storage);
        assertThatThrownBy(() -> blogs.publicArticle("resource-snapshot"))
                .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.code()).isEqualTo(ApiErrorCode.NOT_FOUND));
        verifyNoInteractions(storage);
    }

    @Test
    void bindingReplayAndUndoKeepStableKeysWithoutReusingHistoricalAddresses() {
        var initial = create("binding-replay", "资源", "body", false);
        String key = requestId();
        String markdown = "![图](resource://" + key + ")";
        var input = new dev.amai.portfolio.document.entity.domain.ResourceBinding(key,
                dev.amai.portfolio.document.enums.ResourceType.IMAGE, "REMOTE", "https://example.org/a?token=one", null);
        var first = new BlogContentRequest(initial.revision(), requestId(), markdown, false, List.of(input));
        var saved = blogs.saveContent(initial.id(), first);
        assertThat(saved.resources().getFirst().key()).isEqualTo(key);
        assertThat(saved.resources().getFirst().originalUri()).isEqualTo("example.org");
        assertThat(blogs.saveContent(initial.id(), first).revision()).isEqualTo(saved.revision());
        var placeholder = new dev.amai.portfolio.document.entity.domain.ResourceBinding(key, input.type(),
                "UNRESOLVED", null, null);
        assertThatThrownBy(() -> blogs.saveContent(initial.id(), new BlogContentRequest(initial.revision(),
                first.requestId(), markdown, false, List.of(placeholder))))
                .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.code()).isEqualTo(ApiErrorCode.REQUEST_ID_CONFLICT));
        var removed = blogs.saveContent(initial.id(), new BlogContentRequest(saved.revision(), requestId(),
                "body", false, List.of()));
        assertThat(removed.resources()).isEmpty();
        var restored = blogs.saveContent(initial.id(), new BlogContentRequest(removed.revision(), requestId(),
                markdown, true, List.of(placeholder)));
        assertThat(restored.resources().getFirst().key()).isEqualTo(key);
        assertThat(restored.resources().getFirst().assetId()).isNull();
        assertThat(restored.resourcesReady()).isFalse();
        org.mockito.Mockito.verifyNoInteractions(remote);
    }

    @Test
    void bodyOnlyStillReturnsMarkdownWhenIncludeResourcesSelectedAndDownloadPolicyIsEnforced()
            throws Exception {
        var draft = create("no-resource", "Text", "body", false);
        assertThat(exports.prepare(blogs.exportDocument(draft.id(), "MANAGE").document(), true, true).filename())
                .endsWith(".md");
        assertThatThrownBy(() -> blogs.exportDocument(draft.id(), "PUBLIC").document())
                .isInstanceOf(ApiException.class);
        var published = transition(draft, BlogAction.PUBLISH);
        assertThatThrownBy(() -> blogs.exportDocument(draft.id(), "PUBLIC").document())
                .isInstanceOf(ApiException.class);
        var edited = edit(published, "no-resource", "Text", "body", true);
        assertThat(blogs.exportDocument(edited.id(), "PUBLIC").document().content()).contains("body");

        assertThat(blogs.exportDocument(draft.id(), "MANAGE").document().content()).contains("body");
    }

    @Test
    void duplicateSlugLeavesBoundAssetsAndDocumentsIntact() throws Exception {
        var existing = create("unique-slug", "Existing", "body", true);
        long before = jdbc.queryForObject("SELECT count(*) FROM document", Long.class);
        var imported =
                blogs.importDocument(
                        new MockMultipartFile(
                                "file",
                                "one.md",
                                "text/markdown",
                                "![a](a.png)".getBytes(StandardCharsets.UTF_8)),
                        List.of(new MockMultipartFile("resources", "a.png", "image/png", png())),
                        false, List.of(), requestId());
        Long bound = imported.resources().getFirst().assetId();
        files.discardUnbound(Set.of(bound), account);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT count(*) FROM media_asset WHERE id=?", Long.class, bound))
                .isEqualTo(1);
        assertThatThrownBy(
                        () ->
                                blogs.create(new BlogRequest(null, requestId(), "unique-slug",
                                                "Duplicate",
                                                "summary",
                                                "![new](https://example.com/a.png)",
                                                List.of(), true, true, java.util.List.of())))
                .isInstanceOfSatisfying(ApiException.class,
                        error -> assertThat(error.code()).isEqualTo(ApiErrorCode.BLOG_SLUG_CONFLICT));
        assertThat(jdbc.queryForObject("SELECT count(*) FROM document", Long.class))
                .isEqualTo(before + 1);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM media_asset", Long.class))
                .isEqualTo(1);
        assertThat(objects).hasSize(1);
    }

    @Test
    void competingEditorsCannotBothWriteTheSameRevision() throws Exception {
        var draft = create("concurrent-edit", "Original", "body", true);
        var start = new java.util.concurrent.CountDownLatch(1);
        try (var executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
            java.util.concurrent.Callable<Boolean> write =
                    () -> {
                        start.await();
                        try (var threadIdentity = bindIdentity()) {
                            blogs.saveContent(draft.id(), new BlogContentRequest(draft.revision(),
                                    requestId(), "new body", false, java.util.List.of()));
                            return true;
                        } catch (ApiException e) {
                            assertThat(e.code()).isEqualTo(ApiErrorCode.DOCUMENT_REVISION_CONFLICT);
                            return false;
                        }
                    };
            var first = executor.submit(write);
            var second = executor.submit(write);
            start.countDown();
            assertThat(List.of(first.get(), second.get())).containsExactlyInAnyOrder(true, false);
        }
        assertThat(
                        jdbc.queryForObject(
                                "SELECT revision FROM document WHERE id=?",
                                Long.class,
                                draft.documentId()))
                .isEqualTo(draft.revision() + 1);
    }

    @Test
    void storageReadFailureDoesNotTurnCommittedDraftIntoASaveFailure() throws Exception {
        doThrow(new dev.amai.portfolio.storage.exception.ObjectStorageException("storage read unavailable"))
                .when(storage).open(anyString());
        var draft =
                blogs.importDocument(
                        new MockMultipartFile(
                                "file",
                                "preview.md",
                                "text/markdown",
                                "![a](a.png)".getBytes(StandardCharsets.UTF_8)),
                        List.of(new MockMultipartFile("resources", "a.png", "image/png", png())),
                        false, List.of(), requestId());
        assertThat(draft.previewIssue()).isNull();
        assertThat(draft.content()).contains("resource://");
        assertThat(draft.resources().getFirst().status()).isEqualTo(ResourceStatus.READY);
        assertThat(blogs.get(draft.id()).revision()).isEqualTo(draft.revision());
        assertThat(jdbc.queryForObject("SELECT count(*) FROM blog_post", Long.class)).isEqualTo(1);
        assertThatThrownBy(() -> exports.prepare(blogs.exportDocument(draft.id(), "MANAGE").document(), true, true)
                .writer().write(new ByteArrayOutputStream()))
                .isInstanceOf(ApiException.class);
    }
}
