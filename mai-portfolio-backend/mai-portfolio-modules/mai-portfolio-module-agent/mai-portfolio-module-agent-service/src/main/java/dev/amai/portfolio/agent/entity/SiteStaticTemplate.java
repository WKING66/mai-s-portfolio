package dev.amai.portfolio.agent.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableField;
import com.baomidou.mybatisplus.annotation.TableId;
import lombok.Data;

/** 系统提示或常见问答的可发布正文。 */
@Data
public class SiteStaticTemplate {
    public static final int FAQ = 1;
    public static final int SYSTEM_TEMPLATE = 2;

    @TableId(type = IdType.AUTO)
    private Long id;

    private String templateKey;

    private int kind;

    private String answer;

    private boolean enabled;

    @TableField("is_deleted")
    private boolean deleted;
}
