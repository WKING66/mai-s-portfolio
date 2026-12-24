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

//知识源的当前索引目标及队列状态。一个来源仅保留一条记录。
@Getter
@Setter
@TableName(value = "knowledge_source_sync_queue", autoResultMap = true)
public class KnowledgeSyncQueueDO {
    //队列记录 ID
    @TableId(type = IdType.AUTO)
    private Long id;

    //知识源类型编码
    private Integer sourceType;

    //来源记录 ID
    private Long sourceId;

    //当前队列目标的变更序号
    private Long changeSeq;

    //构建目标的投影指纹，清理任务为空
    private byte[] projectionHash;

    //当前检索生效的变更序号，尚未构建成功或已撤回时为空
    private Long readyChangeSeq;

    //同步动作编码
    private Integer action;

    //队列状态编码
    private Integer status;

    //最早领取时间
    private Instant dueAt;

    //当前租约令牌，也用于确认完成回报重放
    @TableField(jdbcType = JdbcType.OTHER, typeHandler = ObjectTypeHandler.class)
    private UUID leaseToken;

    //当前租约到期时间
    private Instant leaseUntil;

    //当前目标的累计领取次数
    private Integer attemptCount;

    //最近一次执行失败的原因编码
    private Integer lastError;

    //队列记录更新时间
    private Instant updatedAt;
}
