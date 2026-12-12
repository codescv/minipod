package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.junit.Test;

public class FeedbackEmailIntentBuilderTest {

    private static final String SELF = "dev.minipod.app";

    @Test
    public void mailtoUri_encodesRecipient() {
        assertEquals("mailto:agent@example.com", FeedbackEmailIntentBuilder.mailtoUri(" agent@example.com "));
        assertEquals("mailto:", FeedbackEmailIntentBuilder.mailtoUri(null));
        assertEquals("mailto:a%20b@example.com", FeedbackEmailIntentBuilder.mailtoUri("a b@example.com"));
    }

    @Test
    public void orderEmailPackages_prefersConcreteMailtoDefault() {
        List<String> ordered = FeedbackEmailIntentBuilder.orderEmailPackages(
            "com.microsoft.office.outlook",
            "com.microsoft.office.outlook.compose.ComposeLauncherActivity",
            Arrays.asList("com.google.android.gm", "com.microsoft.office.outlook"),
            SELF
        );
        assertEquals(Arrays.asList("com.microsoft.office.outlook", "com.google.android.gm"), ordered);
    }

    @Test
    public void orderEmailPackages_skipsSystemResolverAndPrefersGmail() {
        List<String> ordered = FeedbackEmailIntentBuilder.orderEmailPackages(
            "android",
            "com.android.internal.app.ResolverActivity",
            Arrays.asList("com.example.mail", "com.google.android.gm", "com.example.mail", SELF),
            SELF
        );
        assertEquals(Arrays.asList("com.google.android.gm", "com.example.mail"), ordered);

        assertTrue(FeedbackEmailIntentBuilder.orderEmailPackages(
            "com.android.intentresolver", "com.android.intentresolver.ChooserActivity", null, SELF
        ).isEmpty());
        assertFalse(FeedbackEmailIntentBuilder.isConcreteEmailApp("com.foo", "com.foo.ResolverActivity", SELF));
        assertTrue(FeedbackEmailIntentBuilder.isConcreteEmailApp("com.google.android.gm", null, SELF));
    }

    @Test
    public void isConcreteEmailApp_filtersAospOplusColorOsAndIntentResolvers() {
        assertFalse(FeedbackEmailIntentBuilder.isConcreteEmailApp(
            "android", "com.android.internal.app.ResolverActivity", SELF));
        assertFalse(FeedbackEmailIntentBuilder.isConcreteEmailApp(
            "com.oplus.resolver", "com.oplus.resolver.OplusResolverActivity", SELF));
        assertFalse(FeedbackEmailIntentBuilder.isConcreteEmailApp("com.oplus.resolver", null, SELF));
        assertFalse(FeedbackEmailIntentBuilder.isConcreteEmailApp(
            "com.coloros.resolver", "com.coloros.resolver.ResolverActivity", SELF));
        assertFalse(FeedbackEmailIntentBuilder.isConcreteEmailApp("com.coloros.resolver", null, SELF));
        assertFalse(FeedbackEmailIntentBuilder.isConcreteEmailApp(
            "com.google.android.intentresolver", "com.android.intentresolver.ChooserActivity", SELF));
        assertFalse(FeedbackEmailIntentBuilder.isConcreteEmailApp("com.example.intentresolver", null, SELF));
        assertFalse(FeedbackEmailIntentBuilder.isConcreteEmailApp(
            "com.example.share", "com.example.share.ChooserActivityLauncher", SELF));
        assertFalse(FeedbackEmailIntentBuilder.isConcreteEmailApp(SELF, null, SELF));
        assertTrue(FeedbackEmailIntentBuilder.isConcreteEmailApp(
            "com.google.android.gm", "com.google.android.gm.ComposeActivityGmailExternal", SELF));
        assertTrue(FeedbackEmailIntentBuilder.isConcreteEmailApp(
            "com.oplus.email", "com.android.email.activity.ComposeActivityEmail", SELF));
    }

    @Test
    public void orderEmailPackages_oplusResolverDefaultFallsBackToGmailThenOthers() {
        List<String> ordered = FeedbackEmailIntentBuilder.orderEmailPackages(
            "com.oplus.resolver",
            "com.oplus.resolver.OplusResolverActivity",
            Arrays.asList("com.oplus.resolver", "com.example.mail", "com.google.android.gm"),
            SELF,
            true
        );
        assertEquals(Arrays.asList("com.google.android.gm", "com.example.mail"), ordered);
    }

    @Test
    public void orderEmailPackages_alwaysProbesGmailAfterConcreteDefault() {
        List<String> ordered = FeedbackEmailIntentBuilder.orderEmailPackages(
            "com.microsoft.office.outlook",
            "com.microsoft.office.outlook.compose.ComposeLauncherActivity",
            Collections.singletonList("com.microsoft.office.outlook"),
            SELF,
            true
        );
        assertEquals(Arrays.asList("com.microsoft.office.outlook", "com.google.android.gm"), ordered);

        // Without probing, Gmail only appears when the mailto: query found it.
        assertEquals(
            Collections.singletonList("com.microsoft.office.outlook"),
            FeedbackEmailIntentBuilder.orderEmailPackages(
                "com.microsoft.office.outlook", null, Collections.singletonList("com.microsoft.office.outlook"), SELF
            )
        );
        // No mailto: handler at all: Gmail is still probed (dropped later if not installed).
        assertEquals(
            Collections.singletonList("com.google.android.gm"),
            FeedbackEmailIntentBuilder.orderEmailPackages(null, null, null, SELF, true)
        );
    }

    @Test
    public void pickComposeActivity_prefersMailtoHandlerAndSkipsResolvers() {
        Set<String> mailtoNames = new HashSet<>(Collections.singletonList(
            "com.google.android.gm.ComposeActivityGmailExternal"
        ));
        assertEquals(
            "com.google.android.gm.ComposeActivityGmailExternal",
            FeedbackEmailIntentBuilder.pickComposeActivity(
                "com.google.android.gm",
                Arrays.asList(
                    "com.google.android.gm.ui.ShareActivity",
                    "com.google.android.gm.ComposeActivityGmailExternal"
                ),
                mailtoNames
            )
        );
        assertEquals(
            "com.example.mail.Compose",
            FeedbackEmailIntentBuilder.pickComposeActivity(
                "com.example.mail",
                Arrays.asList("com.example.mail.ResolverActivity", "", null, "com.example.mail.Compose"),
                Collections.<String>emptySet()
            )
        );
        assertNull(FeedbackEmailIntentBuilder.pickComposeActivity("com.example.mail", null, mailtoNames));
        assertNull(FeedbackEmailIntentBuilder.pickComposeActivity(
            "com.example.mail", Collections.singletonList("com.example.mail.ChooserActivity"), mailtoNames));
    }

    @Test
    public void deliveryType_keepsAttachmentMimeUnlessRfc822Matched() {
        assertEquals("image/jpeg", FeedbackEmailIntentBuilder.deliveryType("image/*", "image/jpeg"));
        assertEquals("image/png", FeedbackEmailIntentBuilder.deliveryType("*/*", "image/png"));
        assertEquals("image/jpeg", FeedbackEmailIntentBuilder.deliveryType("image/jpeg", "image/jpeg"));
        assertEquals("message/rfc822", FeedbackEmailIntentBuilder.deliveryType("message/rfc822", "image/jpeg"));
    }

    @Test
    public void plan_directSpecIsExplicitComponentWithoutSelector() {
        FeedbackEmailIntentBuilder.Spec direct = FeedbackEmailIntentBuilder.plan(
            Collections.singletonList(new FeedbackEmailIntentBuilder.SendTarget(
                "com.google.android.gm", "com.google.android.gm.ComposeActivityGmailExternal",
                FeedbackEmailIntentBuilder.deliveryType("image/*", "image/jpeg")
            )),
            "agent@example.com",
            "image/jpeg"
        ).get(0);
        assertEquals(FeedbackEmailIntentBuilder.Strategy.DIRECT_PACKAGE, direct.strategy);
        assertEquals("com.google.android.gm", direct.packageName);
        assertEquals("com.google.android.gm.ComposeActivityGmailExternal", direct.className);
        assertEquals("image/jpeg", direct.type);
        assertFalse(direct.hasSelector());
    }

    @Test
    public void sendTypeCandidates_startWithAttachmentType() {
        assertEquals(
            Arrays.asList("image/jpeg", "image/*", "*/*", "message/rfc822"),
            FeedbackEmailIntentBuilder.sendTypeCandidates("image/jpeg")
        );
        assertEquals("image/*", FeedbackEmailIntentBuilder.sendTypeCandidates(null).get(0));
    }

    @Test
    public void plan_directPackageFirstThenSelectorThenChooser() {
        List<FeedbackEmailIntentBuilder.Spec> plan = FeedbackEmailIntentBuilder.plan(
            Collections.singletonList(new FeedbackEmailIntentBuilder.SendTarget(
                "com.google.android.gm", "com.google.android.gm.ComposeActivityGmailExternal", "image/jpeg"
            )),
            "agent@example.com",
            "image/jpeg"
        );
        assertEquals(3, plan.size());

        FeedbackEmailIntentBuilder.Spec direct = plan.get(0);
        assertEquals(FeedbackEmailIntentBuilder.Strategy.DIRECT_PACKAGE, direct.strategy);
        assertEquals("image/jpeg", direct.type);
        assertEquals("com.google.android.gm", direct.packageName);
        assertEquals("com.google.android.gm.ComposeActivityGmailExternal", direct.className);
        assertNull(direct.selectorMailto);

        FeedbackEmailIntentBuilder.Spec selector = plan.get(1);
        assertEquals(FeedbackEmailIntentBuilder.Strategy.MAILTO_SELECTOR, selector.strategy);
        assertNull("selector fallback must not call setType", selector.type);
        assertEquals("mailto:agent@example.com", selector.selectorMailto);
        assertNull(selector.packageName);

        FeedbackEmailIntentBuilder.Spec chooser = plan.get(2);
        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, chooser.strategy);
        assertEquals("image/jpeg", chooser.type);
        assertNull(chooser.selectorMailto);
    }

    @Test
    public void plan_withoutResolvedEmailAppStartsWithSelector() {
        List<FeedbackEmailIntentBuilder.Spec> plan = FeedbackEmailIntentBuilder.plan(null, "a@b.co", "image/png");
        assertEquals(2, plan.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.MAILTO_SELECTOR, plan.get(0).strategy);
        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, plan.get(1).strategy);
    }

    @Test
    public void plan_neverCombinesTypeAndMailtoSelector() {
        List<FeedbackEmailIntentBuilder.Spec> plan = FeedbackEmailIntentBuilder.plan(
            Arrays.asList(
                new FeedbackEmailIntentBuilder.SendTarget("com.google.android.gm", null, "image/*"),
                new FeedbackEmailIntentBuilder.SendTarget("com.example.mail", null, "*/*")
            ),
            "agent@example.com",
            "image/webp"
        );
        for (FeedbackEmailIntentBuilder.Spec spec : plan) {
            assertFalse(spec.strategy + " combines setType + mailto selector", spec.hasType() && spec.hasSelector());
            assertNotNull(spec.strategy);
        }
        try {
            new FeedbackEmailIntentBuilder.Spec(
                FeedbackEmailIntentBuilder.Strategy.MAILTO_SELECTOR, "image/jpeg", null, null, "mailto:"
            );
            fail("Spec must reject setType + mailto: selector");
        } catch (IllegalStateException expected) {
            // ok
        }
    }

    @Test
    public void sendTypeCandidates_textPlainNeverProbesImageWildcard() {
        assertEquals(
            Arrays.asList("text/plain", "text/*", "*/*", "message/rfc822"),
            FeedbackEmailIntentBuilder.sendTypeCandidates("text/plain")
        );
        assertFalse(FeedbackEmailIntentBuilder.sendTypeCandidates("text/plain").contains("image/*"));
    }

    @Test
    public void planForAttachments_zeroAttachmentsUsesSendToThenRfc822Chooser() {
        List<FeedbackEmailIntentBuilder.Spec> plan = FeedbackEmailIntentBuilder.planForAttachments(
            Collections.<FeedbackEmailIntentBuilder.SendTarget>emptyList(),
            "agent@example.com",
            Collections.<String>emptyList()
        );
        assertEquals(2, plan.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.SENDTO, plan.get(0).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SENDTO, plan.get(0).action);
        assertEquals("mailto:agent@example.com", plan.get(0).selectorMailto);
        assertFalse(plan.get(0).hasSelector());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, plan.get(1).strategy);
        assertEquals("message/rfc822", plan.get(1).type);
    }

    @Test
    public void resolveTargetsAndPlan_supportsTextPlainSingleAndMixedMultipleAttachments() {
        // 1 text/plain attachment -> ACTION_SEND with type text/plain
        List<FeedbackEmailIntentBuilder.SendTarget> singleTextTargets = FeedbackEmailIntentBuilder.resolveTargets(
            Collections.singletonList("com.google.android.gm"),
            Collections.singleton("com.google.android.gm.ComposeActivityGmailExternal"),
            Collections.singletonList("text/plain"),
            (pkg, action, mime) -> {
                assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND, action);
                if ("com.google.android.gm".equals(pkg) && "text/plain".equals(mime)) {
                    return Collections.singletonList("com.google.android.gm.ComposeActivityGmailExternal");
                }
                return Collections.emptyList();
            }
        );
        assertEquals(1, singleTextTargets.size());
        assertEquals("text/plain", singleTextTargets.get(0).type);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND, singleTextTargets.get(0).action);

        // 2 mixed attachments (image/png + text/plain) -> ACTION_SEND_MULTIPLE with type */*
        // Default email app lacks ACTION_SEND_MULTIPLE; Gmail declares a distinct MultiComposeActivity!
        List<FeedbackEmailIntentBuilder.SendTarget> multiTargets = FeedbackEmailIntentBuilder.resolveTargets(
            Arrays.asList("com.legacy.mail", "com.google.android.gm"),
            Collections.singleton("com.google.android.gm.ComposeActivityGmailExternal"),
            Arrays.asList("image/png", "text/plain"),
            (pkg, action, mime) -> {
                assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, action);
                if ("com.legacy.mail".equals(pkg)) {
                    return Collections.emptyList(); // omits SEND_MULTIPLE
                }
                if ("com.google.android.gm".equals(pkg) && "*/*".equals(mime)) {
                    return Collections.singletonList("com.google.android.gm.MultiComposeActivity");
                }
                return Collections.emptyList();
            }
        );
        assertEquals(1, multiTargets.size());
        assertEquals("com.google.android.gm", multiTargets.get(0).packageName);
        assertEquals("com.google.android.gm.MultiComposeActivity", multiTargets.get(0).className);
        assertEquals("*/*", multiTargets.get(0).type);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, multiTargets.get(0).action);

        List<FeedbackEmailIntentBuilder.Spec> multiPlan = FeedbackEmailIntentBuilder.planForAttachments(
            multiTargets,
            "agent@example.com",
            Arrays.asList("image/png", "text/plain")
        );
        assertEquals(2, multiPlan.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.DIRECT_PACKAGE, multiPlan.get(0).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, multiPlan.get(0).action);
        assertEquals("*/*", multiPlan.get(0).type);
        assertEquals("com.google.android.gm.MultiComposeActivity", multiPlan.get(0).className);
        assertFalse(multiPlan.get(0).hasSelector());

        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, multiPlan.get(1).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, multiPlan.get(1).action);
        assertEquals("*/*", multiPlan.get(1).type);
        assertFalse(multiPlan.get(1).hasSelector());

        // When no package supports ACTION_SEND_MULTIPLE, falls directly to ACTION_SEND_MULTIPLE chooser
        List<FeedbackEmailIntentBuilder.Spec> fallbackPlan = FeedbackEmailIntentBuilder.planForAttachments(
            Collections.<FeedbackEmailIntentBuilder.SendTarget>emptyList(),
            "agent@example.com",
            Arrays.asList("image/png", "text/plain")
        );
        assertEquals(1, fallbackPlan.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, fallbackPlan.get(0).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, fallbackPlan.get(0).action);
        assertEquals("*/*", fallbackPlan.get(0).type);
        assertFalse(fallbackPlan.get(0).hasSelector());
    }
}
