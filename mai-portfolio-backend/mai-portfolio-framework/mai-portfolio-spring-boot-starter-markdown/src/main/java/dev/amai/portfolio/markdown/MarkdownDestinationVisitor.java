package dev.amai.portfolio.markdown;

import java.util.ArrayList;
import java.util.List;
import org.commonmark.node.LinkReferenceDefinition;
import org.commonmark.node.Text;
import java.util.function.BiPredicate;
import java.util.function.BiFunction;
import org.commonmark.node.AbstractVisitor;
import org.commonmark.node.Image;
import org.commonmark.node.Link;
import org.commonmark.node.Node;

/** 一棵 Markdown AST 的地址改写与源码编辑收集；每次 rewrite 创建一个实例。 */
final class MarkdownDestinationVisitor extends AbstractVisitor {
    private final BiFunction<String, Boolean, String> destination;
    private final String source;
    private final BiPredicate<String, String> sensitive;
    private final List<Edit> edits = new ArrayList<>();

    /** 节点保留 AST 引用，延后渲染时才能包含所有嵌套子节点的修改。 */
    record Edit(
            int start,

            int end,

            Node node) {}

    MarkdownDestinationVisitor(String source, BiFunction<String, Boolean, String> destination, BiPredicate<String, String> sensitive) {
        this.source = source;
        this.sensitive = sensitive;
        this.destination = destination;
    }

    @Override
    public void visit(Image node) {
        rewrite(node, node.getDestination(), node.getTitle(), node::setDestination, node::setTitle);
    }

    @Override
    public void visit(Link node) {
        rewrite(node, node.getDestination(), node.getTitle(), node::setDestination, node::setTitle);
    }

    private void rewrite(Node node, String before, String title, java.util.function.Consumer<String> setDestination,
            java.util.function.Consumer<String> setTitle) {
        String after = destination.apply(before, node instanceof Image);
        setDestination.accept(after);
        int childStart = edits.size();
        visitChildren(node);
        boolean sanitized = sanitize(node, after, title, setTitle);
        // 引用式用法以 ] 结束，即使目标未变也必须展开。其余未变节点保留源码。
        var last = node.getSourceSpans().getLast();
        if (sanitized || !before.equals(after) || edits.size() != childStart
                || source.charAt(last.getInputIndex() + last.getLength() - 1) == ']') {
            changed(node);
        }
    }

    private boolean sanitize(Node node, String target, String title, java.util.function.Consumer<String> setTitle) {
        if (unsafeLabel(node, target)) {
            // 只剥离敏感文字，强调等任意层级中的图片也必须保留其资源身份。
            clearLabel(node);
            node.appendChild(new Text(node instanceof Image ? "图片" : "链接"));
            setTitle.accept(null);
            return true;
        }
        if (title != null && sensitive.test(target, title)) {
            setTitle.accept(null);
            return true;
        }
        return false;
    }

    private void clearLabel(Node node) {
        for (Node child = node.getFirstChild(); child != null; ) {
            Node next = child.getNext();
            if (!(child instanceof Image)) {
                clearLabel(child);
                if (child.getFirstChild() == null) {
                    child.unlink();
                }
            }
            child = next;
        }
    }

    List<Edit> edits() {
        return List.copyOf(edits);
    }

    private boolean unsafeLabel(Node node, String target) {
        var label = new StringBuilder();
        appendLabel(node, label);
        return sensitive.test(target, label.toString());
    }

    private void appendLabel(Node node, StringBuilder label) {
        if (node instanceof Text text) {
            label.append(text.getLiteral());
        }
        for (Node child = node.getFirstChild(); child != null; child = child.getNext()) {
            if (!(child instanceof Image)) {
                appendLabel(child, label);
            }
        }
    }

    @Override
    public void visit(LinkReferenceDefinition node) {
        changed(node);
    }

    private void changed(Node node) {
        var spans = node.getSourceSpans();
        if (spans.isEmpty()) {
            throw new IllegalStateException("Missing Markdown source position");
        }
        var first = spans.getFirst();
        var last = spans.getLast();
        edits.add(new Edit(first.getInputIndex(), last.getInputIndex() + last.getLength(), node));
    }
}
