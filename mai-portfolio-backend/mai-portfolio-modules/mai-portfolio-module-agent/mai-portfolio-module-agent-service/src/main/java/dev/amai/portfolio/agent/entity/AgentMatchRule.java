package dev.amai.portfolio.agent.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableField;
import com.baomidou.mybatisplus.annotation.TableId;
import lombok.Getter;
import lombok.Setter;

/** 一条黑名单或静态常见问答别名，后者通过模板编号关联正文。 */
@Getter
@Setter
public class AgentMatchRule {
    public static final int CONTAINS = 1;
    public static final int WORD = 2;
    public static final int FAQ_ALIAS = 3;

    @TableId(type = IdType.AUTO)
    private Long id;

    private int mode;

    private String phrase;

    private Long templateId;

    private int priority;

    private boolean enabled;

    @TableField("is_deleted")
    private boolean deleted;
}
