package dev.amai.portfolio.knowledge.entity.domain;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableField;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import java.time.Instant;
import java.util.UUID;
import lombok.Getter;
import lombok.Setter;
import org.apache.ibatis.type.JdbcType;
import org.apache.ibatis.type.ObjectTypeHandler;

/** 知识源的当前索引目标及队列状态。一个来源仅保留一条记录。 */
@Getter
@Setter
@TableName(value = "knowledge_source_sync_queue", autoResultMap = true)
public class KnowledgeSyncQueueDO {
    @TableId(type = IdType.AUTO)
    private Long id;

    private Integer sourceType;

    private Long sourceId;

    private Long changeSeq;

    private byte[] projectionHash;

    private Integer action;

    private Integer buildMode;

    private Integer status;

    private Instant dueAt;

    @TableField(jdbcType = JdbcType.OTHER, typeHandler = ObjectTypeHandler.class)
    private UUID leaseToken;

    private Instant leaseUntil;

    private Integer attemptCount;

    private Integer lastError;

    private Instant updatedAt;
}
