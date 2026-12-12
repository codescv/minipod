package dev.minipod.app;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Pure-Java (JVM unit-testable) planning for Agent Feedback email delivery across 0 attachments
 * ({@code ACTION_SENDTO}), 1 attachment ({@code ACTION_SEND}, image OR {@code text/plain} log),
 * and 2+ attachments ({@code ACTION_SEND_MULTIPLE}, mixed image + {@code text/plain} log).
 *
 * <p>A {@link Spec} can never carry both a MIME type and a {@code mailto:} selector.
 */
final class FeedbackEmailIntentBuilder {

    static final String GMAIL_PACKAGE = "com.google.android.gm";
    static final String ACTION_SENDTO = "android.intent.action.SENDTO";
    static final String ACTION_SEND = "android.intent.action.SEND";
    static final String ACTION_SEND_MULTIPLE = "android.intent.action.SEND_MULTIPLE";

    /** Packages / activities that are system resolvers or choosers, never concrete email apps. */
    private static final Set<String> SYSTEM_RESOLVER_PACKAGES = new LinkedHashSet<>();

    static {
        SYSTEM_RESOLVER_PACKAGES.add("android");
        SYSTEM_RESOLVER_PACKAGES.add("com.android.intentresolver");
        SYSTEM_RESOLVER_PACKAGES.add("com.google.android.intentresolver");
        SYSTEM_RESOLVER_PACKAGES.add("com.android.internal.app");
        // ColorOS / OPPO / OnePlus system resolver that hijacked image feedback into generic share sheet.
        SYSTEM_RESOLVER_PACKAGES.add("com.oplus.resolver");
    }

    /** Activity-name markers for resolvers/choosers (ResolverActivity, OplusResolverActivity, ChooserActivityLauncher, ...). */
    private static final String[] RESOLVER_ACTIVITY_MARKERS = { "resolveractivity", "chooseractivity" };

    enum Strategy {
        SENDTO,
        DIRECT_PACKAGE,
        MAILTO_SELECTOR,
        CHOOSER
    }

    /** Action-aware PackageManager probe callback so ACTION_SEND and ACTION_SEND_MULTIPLE resolve independently. */
    interface SendActivityQuery {
        List<String> querySend(String packageName, String action, String mimeType);
    }

    /** Immutable description of one feedback email launch attempt. */
    static final class Spec {
        final Strategy strategy;
        /** Intent action: {@code ACTION_SENDTO}, {@code ACTION_SEND}, or {@code ACTION_SEND_MULTIPLE}. */
        final String action;
        /** MIME type for {@code Intent#setType}; {@code null} means "do not call setType". */
        final String type;
        /** Target package for {@code Intent#setPackage}; {@code null} for none. */
        final String packageName;
        /** Target activity class for {@code Intent#setClassName}; {@code null} for none. */
        final String className;
        /** {@code mailto:} URI for an {@code ACTION_SENDTO} data/selector; {@code null} for none. */
        final String selectorMailto;

        Spec(Strategy strategy, String type, String packageName, String className, String selectorMailto) {
            this(strategy, strategy == Strategy.SENDTO ? ACTION_SENDTO : ACTION_SEND, type, packageName, className, selectorMailto);
        }

        Spec(
            Strategy strategy,
            String action,
            String type,
            String packageName,
            String className,
            String selectorMailto
        ) {
            if (type != null && selectorMailto != null) {
                throw new IllegalStateException(
                    action + " must not combine setType(" + type + ") with a mailto: selector"
                );
            }
            if (className != null && packageName == null) {
                throw new IllegalStateException("className requires packageName");
            }
            this.strategy = strategy;
            this.action = action;
            this.type = type;
            this.packageName = packageName;
            this.className = className;
            this.selectorMailto = selectorMailto;
        }

        boolean hasType() {
            return type != null;
        }

        boolean hasSelector() {
            return strategy == Strategy.MAILTO_SELECTOR && selectorMailto != null;
        }
    }

    /** A resolved {@code ACTION_SEND} or {@code ACTION_SEND_MULTIPLE} activity inside an email package. */
    static final class SendTarget {
        final String action;
        final String packageName;
        final String className;
        final String type;

        SendTarget(String packageName, String className, String type) {
            this(ACTION_SEND, packageName, className, type);
        }

        SendTarget(String action, String packageName, String className, String type) {
            this.action = action;
            this.packageName = packageName;
            this.className = className;
            this.type = type;
        }
    }

    private FeedbackEmailIntentBuilder() {}

    /** Builds the {@code mailto:} URI (recipient percent-encoded) used for probes and selectors. */
    static String mailtoUri(String to) {
        String recipient = to == null ? "" : to.trim();
        return "mailto:" + encodeRecipient(recipient);
    }

    /** True if {@code packageName}/{@code activityName} names a concrete app rather than a resolver/chooser. */
    static boolean isConcreteEmailApp(String packageName, String activityName, String selfPackage) {
        if (packageName == null || packageName.trim().isEmpty()) return false;
        String pkg = packageName.trim();
        if (SYSTEM_RESOLVER_PACKAGES.contains(pkg)) return false;
        String lowerPkg = pkg.toLowerCase(Locale.ROOT);
        if (lowerPkg.endsWith(".resolver") || lowerPkg.endsWith(".intentresolver")) return false;
        if (selfPackage != null && selfPackage.equals(pkg)) return false;
        if (activityName != null) {
            String lower = activityName.trim().toLowerCase(Locale.ROOT);
            if (lower.startsWith("com.android.internal.app.")) return false;
            for (String marker : RESOLVER_ACTIVITY_MARKERS) {
                if (lower.contains(marker)) return false;
            }
        }
        return true;
    }

    static List<String> orderEmailPackages(
        String defaultPackage,
        String defaultActivity,
        List<String> candidatePackages,
        String selfPackage
    ) {
        return orderEmailPackages(defaultPackage, defaultActivity, candidatePackages, selfPackage, false);
    }

    static List<String> orderEmailPackages(
        String defaultPackage,
        String defaultActivity,
        List<String> candidatePackages,
        String selfPackage,
        boolean alwaysProbeGmail
    ) {
        LinkedHashSet<String> ordered = new LinkedHashSet<>();
        if (isConcreteEmailApp(defaultPackage, defaultActivity, selfPackage)) {
            ordered.add(defaultPackage.trim());
        }
        List<String> candidates = candidatePackages == null
            ? Collections.<String>emptyList()
            : candidatePackages;
        if (alwaysProbeGmail && isConcreteEmailApp(GMAIL_PACKAGE, null, selfPackage)) {
            ordered.add(GMAIL_PACKAGE);
        }
        for (String pkg : candidates) {
            if (GMAIL_PACKAGE.equals(pkg) && isConcreteEmailApp(pkg, null, selfPackage)) {
                ordered.add(pkg);
            }
        }
        for (String pkg : candidates) {
            if (isConcreteEmailApp(pkg, null, selfPackage)) ordered.add(pkg.trim());
        }
        return new ArrayList<>(ordered);
    }

    /**
     * MIME types to probe (in order) when looking for a single-attachment {@code ACTION_SEND}
     * activity: exact MIME, its top-level wildcard (when concrete), {@code *}{@code /*}, then
     * {@code message/rfc822}. Never probes {@code image/*} for {@code text/plain}.
     */
    static List<String> sendTypeCandidates(String mimeType) {
        LinkedHashSet<String> types = new LinkedHashSet<>();
        String normalized = FeedbackAttachmentNames.normalizeMime(mimeType);
        types.add(normalized);
        int slash = normalized.indexOf('/');
        if (slash > 0) {
            String top = normalized.substring(0, slash);
            String sub = normalized.substring(slash + 1);
            if (!"*".equals(top) && !"*".equals(sub)) {
                types.add(top + "/*");
            }
        }
        types.add("*/*");
        types.add("message/rfc822");
        return new ArrayList<>(types);
    }

    /** Computes the common MIME type across multiple attachments ({@code *}{@code /*} when mixed). */
    static String commonMimeType(List<String> mimeTypes) {
        if (mimeTypes == null || mimeTypes.isEmpty()) return "*/*";
        String first = FeedbackAttachmentNames.normalizeMime(mimeTypes.get(0));
        if (mimeTypes.size() == 1) return first;

        boolean allEqual = true;
        int firstSlash = first.indexOf('/');
        String firstTop = firstSlash > 0 ? first.substring(0, firstSlash) : "*";
        boolean sameTop = !"*".equals(firstTop);

        for (int i = 1; i < mimeTypes.size(); i++) {
            String next = FeedbackAttachmentNames.normalizeMime(mimeTypes.get(i));
            if (!first.equals(next)) {
                allEqual = false;
            }
            int slash = next.indexOf('/');
            String top = slash > 0 ? next.substring(0, slash) : "*";
            if (!firstTop.equals(top)) {
                sameTop = false;
            }
        }
        if (allEqual) return first;
        if (sameTop) return firstTop + "/*";
        return "*/*";
    }

    /** MIME types to probe (in order) for {@code ACTION_SEND_MULTIPLE} (2+ attachments). */
    static List<String> sendMultipleTypeCandidates(List<String> mimeTypes) {
        LinkedHashSet<String> types = new LinkedHashSet<>();
        types.add(commonMimeType(mimeTypes));
        types.add("*/*");
        types.add("message/rfc822");
        return new ArrayList<>(types);
    }

    /**
     * Picks the explicit compose activity among the package's matches: prefers an activity that
     * also handles {@code mailto:}, otherwise the first concrete non-resolver match.
     */
    static String pickComposeActivity(
        String packageName,
        List<String> sendActivityNames,
        Set<String> mailtoActivityNames
    ) {
        if (sendActivityNames == null) return null;
        String first = null;
        for (String name : sendActivityNames) {
            if (name == null || name.trim().isEmpty()) continue;
            if (!isConcreteEmailApp(packageName, name, null)) continue;
            if (mailtoActivityNames != null && mailtoActivityNames.contains(name)) return name;
            if (first == null) first = name;
        }
        return first;
    }

    /**
     * Action-aware pure-Java target resolver: queries {@code ACTION_SEND} for 1 attachment and
     * {@code ACTION_SEND_MULTIPLE} for 2+ attachments. Packages without a matching filter for the
     * requested action are skipped so the next email candidate is tried.
     */
    static List<SendTarget> resolveTargets(
        List<String> orderedPackages,
        Set<String> mailtoActivityNames,
        List<String> attachmentMimes,
        SendActivityQuery query
    ) {
        if (orderedPackages == null || orderedPackages.isEmpty() || attachmentMimes == null || attachmentMimes.isEmpty() || query == null) {
            return Collections.emptyList();
        }
        final boolean multiple = attachmentMimes.size() >= 2;
        final String action = multiple ? ACTION_SEND_MULTIPLE : ACTION_SEND;
        final List<String> candidates = multiple
            ? sendMultipleTypeCandidates(attachmentMimes)
            : sendTypeCandidates(attachmentMimes.get(0));
        final String primaryMime = multiple
            ? commonMimeType(attachmentMimes)
            : FeedbackAttachmentNames.normalizeMime(attachmentMimes.get(0));

        List<SendTarget> targets = new ArrayList<>();
        for (String pkg : orderedPackages) {
            if (pkg == null || pkg.trim().isEmpty()) continue;
            for (String probeType : candidates) {
                List<String> names = query.querySend(pkg, action, probeType);
                String className = pickComposeActivity(pkg, names, mailtoActivityNames);
                if (className != null) {
                    targets.add(new SendTarget(
                        action,
                        pkg,
                        className,
                        deliveryType(probeType, primaryMime)
                    ));
                    break;
                }
            }
        }
        return targets;
    }

    static String deliveryType(String matchedType, String attachmentMime) {
        if ("message/rfc822".equals(matchedType)) return matchedType;
        return FeedbackAttachmentNames.normalizeMime(attachmentMime);
    }

    static Spec directSpec(SendTarget target) {
        return new Spec(Strategy.DIRECT_PACKAGE, target.action, target.type, target.packageName, target.className, null);
    }

    static Spec selectorSpec(String to) {
        return new Spec(Strategy.MAILTO_SELECTOR, ACTION_SEND, null, null, null, mailtoUri(to));
    }

    static Spec chooserSpec(String mimeType) {
        return new Spec(Strategy.CHOOSER, ACTION_SEND, FeedbackAttachmentNames.normalizeMime(mimeType), null, null, null);
    }

    static Spec chooserMultipleSpec(String mimeType) {
        return new Spec(Strategy.CHOOSER, ACTION_SEND_MULTIPLE, FeedbackAttachmentNames.normalizeMime(mimeType), null, null, null);
    }

    /** Single-attachment launch plan (kept for backwards compatibility). */
    static List<Spec> plan(List<SendTarget> directTargets, String to, String mimeType) {
        List<Spec> specs = new ArrayList<>();
        if (directTargets != null) {
            for (SendTarget target : directTargets) {
                if (target != null && target.packageName != null) specs.add(directSpec(target));
            }
        }
        specs.add(selectorSpec(to));
        specs.add(chooserSpec(mimeType));
        return specs;
    }

    /**
     * Full ordered launch plan for 0, 1, or 2+ attachments:
     * <ul>
     *   <li>0 attachments: {@code ACTION_SENDTO} ({@code mailto:}) -> {@code ACTION_SEND} {@code message/rfc822} chooser.</li>
     *   <li>1 attachment: direct {@code ACTION_SEND} -> {@code MAILTO_SELECTOR} -> {@code ACTION_SEND} chooser.</li>
     *   <li>2+ attachments: direct {@code ACTION_SEND_MULTIPLE} ({@code hasSelector == false}) -> {@code ACTION_SEND_MULTIPLE} chooser.</li>
     * </ul>
     */
    static List<Spec> planForAttachments(
        List<SendTarget> directTargets,
        String to,
        List<String> attachmentMimes
    ) {
        if (attachmentMimes == null || attachmentMimes.isEmpty()) {
            List<Spec> specs = new ArrayList<>(2);
            specs.add(new Spec(Strategy.SENDTO, ACTION_SENDTO, null, null, null, mailtoUri(to)));
            specs.add(new Spec(Strategy.CHOOSER, ACTION_SEND, "message/rfc822", null, null, null));
            return specs;
        }
        if (attachmentMimes.size() == 1) {
            return plan(directTargets, to, attachmentMimes.get(0));
        }
        List<Spec> specs = new ArrayList<>();
        if (directTargets != null) {
            for (SendTarget target : directTargets) {
                if (target != null && target.packageName != null) {
                    specs.add(new Spec(
                        Strategy.DIRECT_PACKAGE,
                        ACTION_SEND_MULTIPLE,
                        target.type,
                        target.packageName,
                        target.className,
                        null
                    ));
                }
            }
        }
        specs.add(chooserMultipleSpec(commonMimeType(attachmentMimes)));
        return specs;
    }

    private static String encodeRecipient(String value) {
        StringBuilder sb = new StringBuilder();
        byte[] bytes = value.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        for (byte b : bytes) {
            int c = b & 0xff;
            boolean unreserved = (c >= 'A' && c <= 'Z')
                || (c >= 'a' && c <= 'z')
                || (c >= '0' && c <= '9')
                || c == '-' || c == '_' || c == '.' || c == '~' || c == '@' || c == '+';
            if (unreserved) {
                sb.append((char) c);
            } else {
                sb.append('%').append(String.format(Locale.ROOT, "%02X", c));
            }
        }
        return sb.toString();
    }
}
