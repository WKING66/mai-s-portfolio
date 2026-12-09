package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.assertThat;

import dev.amai.portfolio.agent.client.AgentAiClient;
import dev.amai.portfolio.agent.entity.AgentExecutionSnapshot;
import dev.amai.portfolio.agent.entity.AgentTurn;
import dev.amai.portfolio.agent.enums.AgentTurnState;
import dev.amai.portfolio.agent.mapper.AgentTurnMapper;
import dev.amai.portfolio.agent.service.AgentConversationService;
import dev.amai.portfolio.agent.service.AgentConversationService.TurnView;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.transaction.annotation.Transactional;

@SpringBootTest(properties = "portfolio.bootstrap.enabled=false")
@ActiveProfiles("dev")
@EnabledIfEnvironmentVariable(named = "PSQL_PASSWORD", matches = ".+")
class SchemaContractTest extends AuthKeyTestSupport {
    @MockitoBean org.redisson.api.RedissonClient redisson;
    @Autowired JdbcTemplate jdbc;

    @Autowired AgentTurnMapper agentTurnMapper;

    @Autowired AgentConversationService agentConversationService;

    @Autowired AgentAiClient agentAiClient;

    /** 验证普通正文和携带 v2 标记的正文通过 PostgreSQL、历史详情与 SSE 回放原样往返。 */
    @ParameterizedTest
    @ValueSource(strings = {"回答", "\uE000v2\uE000回答😀 [1]\uE000r1\uE000\uE000r2\uE000"})
    @Transactional
    void agentTurnSourcesRoundTripThroughHistoryAndExecutionReplay(String answer) {
        String requestId = UUID.randomUUID().toString();
        String owner = "visitor:" + requestId;
        Long conversationId = Long.valueOf(agentConversationService.create(owner, true));
        long executionId = Long.MAX_VALUE - conversationId;
        AgentTurn pending = new AgentTurn(requestId, conversationId, null, "问题", "", AgentTurnState.PENDING,
                null, OffsetDateTime.now().plusMinutes(1));
        assertThat(agentTurnMapper.insertPending(pending)).isOne();
        assertThat(agentTurnMapper.byRequestId(requestId).getSources()).isEmpty();
        assertThat(agentTurnMapper.attach(requestId, executionId)).isOne();

        List<String> sources = List.of("z-first", "a-second");
        assertThat(agentTurnMapper.saveTerminal(requestId, executionId, answer, sources,
                AgentTurnState.COMPLETED, null, 2L, 3L, 1)).isOne();
        assertThat(agentTurnMapper.saveTerminal(requestId, executionId, "迟到的回答", List.of(),
                AgentTurnState.INTERRUPTED, null, null, null, 3)).isZero();

        AgentTurn saved = agentConversationService.ownedExecution(executionId, owner);
        assertThat(saved.getAnswer()).isEqualTo(answer);
        assertThat(saved.getSources()).containsExactlyElementsOf(sources);
        assertThat(agentConversationService.snapshot(saved).sources()).containsExactlyElementsOf(sources);
        TurnView historyTurn = agentConversationService.details(conversationId, owner).turns().getFirst();
        assertThat(historyTurn.text()).isEqualTo(answer);
        assertThat(historyTurn.sources()).containsExactlyElementsOf(sources);
        List<String> events = new ArrayList<>();
        List<AgentExecutionSnapshot> snapshots = new ArrayList<>();
        agentConversationService.events(saved, (event, eventJson) -> {
            events.add(event);
            snapshots.add(agentAiClient.snapshot(eventJson));
        }, () -> {});
        assertThat(events).containsExactly("snapshot", "terminal");
        assertThat(snapshots).allSatisfy(snapshot -> {
            assertThat(snapshot.text()).isEqualTo(answer);
            assertThat(snapshot.sources()).containsExactlyElementsOf(sources);
        });
    }

    @Test
    void allBusinessTablesUseIdentityPrimaryKeys() {
        List<String> tables = jdbc.queryForList("""
            SELECT tablename FROM pg_tables
            WHERE schemaname = current_schema() AND tablename <> 'flyway_schema_history'
            """, String.class);
        List<String> expectedTables = List.of(
            "user_account", "user_profile", "site_config", "project", "project_link", "tag", "media_asset",
            "project_tag", "project_media", "document", "document_content", "blog_post",
            "document_resource", "document_content_tag", "document_import_task",
            "document_processing_task", "agent_conversation", "agent_turn", "knowledge_source_sync_queue");
        assertThat(tables).containsExactlyInAnyOrderElementsOf(expectedTables);
        Integer count = jdbc.queryForObject("""
            SELECT COUNT(*) FROM information_schema.columns
            WHERE table_schema = current_schema() AND column_name = 'id'
              AND data_type = 'bigint' AND is_identity = 'YES'
            """, Integer.class);
        assertThat(count).isEqualTo(expectedTables.size());
        Integer primaryKeys = jdbc.queryForObject("""
            SELECT COUNT(*) FROM information_schema.table_constraints c
            JOIN information_schema.key_column_usage k
              ON k.constraint_schema = c.constraint_schema AND k.constraint_name = c.constraint_name
            WHERE c.table_schema = current_schema() AND c.constraint_type = 'PRIMARY KEY'
              AND k.column_name = 'id'
            """, Integer.class);
        assertThat(primaryKeys).isEqualTo(expectedTables.size());
        List<String> uniqueIndexes = jdbc.queryForList("""
            SELECT indexname FROM pg_indexes
            WHERE schemaname = current_schema()
              AND tablename IN ('user_account', 'tag', 'blog_post')
            """, String.class);
        assertThat(uniqueIndexes).contains("uk_user_account_username_ci", "uk_tag_slug_ci",
            "uk_tag_kind_name", "uk_blog_post_slug_ci");
    }

    @Test
    void statesAreSmallintsAndForeignKeysNeverCascade() {
        Integer nonSmallint = jdbc.queryForObject("""
            SELECT COUNT(*) FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name <> 'flyway_schema_history'
              AND column_name IN
              ('status', 'type', 'kind', 'role', 'source_type', 'origin_type',
               'asset_type', 'link_type', 'is_visible', 'is_featured',
               'allow_visitor_download', 'source_format', 'task_type', 'group_code')
              AND data_type <> 'smallint'
            """, Integer.class);
        assertThat(nonSmallint).isZero();
        Integer cascading = jdbc.queryForObject("""
            SELECT COUNT(*) FROM information_schema.referential_constraints
            WHERE constraint_schema = current_schema() AND delete_rule <> 'RESTRICT'
            """, Integer.class);
        assertThat(cascading).isZero();
        Integer foreignKeys = jdbc.queryForObject("""
            SELECT COUNT(*) FROM information_schema.referential_constraints
            WHERE constraint_schema = current_schema()
            """, Integer.class);
        assertThat(foreignKeys).isEqualTo(8);
        Integer businessChecks = jdbc.queryForObject("""
            SELECT COUNT(*) FROM pg_constraint
            WHERE connamespace = current_schema()::regnamespace AND contype = 'c'
            """, Integer.class);
        // V23 为检索生效版本新增一条正值检查，其余迁移的检查约束数量不变。
        assertThat(businessChecks).isEqualTo(27);
    }

    @Test
    void everyBusinessTableAndColumnHasDatabaseDescription() {
        Integer missingTableComments = jdbc.queryForObject("""
            SELECT COUNT(*) FROM pg_class c
            WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
              AND c.relname <> 'flyway_schema_history'
              AND obj_description(c.oid, 'pg_class') IS NULL
            """, Integer.class);
        Integer missingColumnComments = jdbc.queryForObject("""
            SELECT COUNT(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
            WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
              AND c.relname <> 'flyway_schema_history'
              AND a.attnum > 0 AND NOT a.attisdropped
              AND col_description(c.oid, a.attnum) IS NULL
            """, Integer.class);
        assertThat(missingTableComments).isZero();
        assertThat(missingColumnComments).isZero();
    }
}
