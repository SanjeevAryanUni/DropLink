package app.droplink;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.Dialog;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.animation.AccelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.OvershootInterpolator;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Shared 3D View choreography helpers for rounded surfaces, spring card reveals,
 * QR pairing flips, and 3D modal sheets respecting Android animator scale.
 */
public final class CardAnimator {
    private CardAnimator() {}

    public static void styleSurface(View view, int fillColor, int strokeColor, int radiusDp, float elevationDp) {
        float density = view.getResources().getDisplayMetrics().density;
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(fillColor);
        bg.setCornerRadius(radiusDp * density);
        if (strokeColor != 0) {
            bg.setStroke(Math.max(1, (int) (density + 0.5f)), strokeColor);
        }
        view.setBackground(bg);
        view.setElevation(elevationDp * density);
        view.setCameraDistance(8000f * density);
    }

    public static void animateCardEnter(View view, int staggerIndex) {
        float density = view.getResources().getDisplayMetrics().density;
        view.setCameraDistance(8000f * density);
        if (!ValueAnimator.areAnimatorsEnabled()) {
            view.setAlpha(1f);
            view.setRotationX(0f);
            view.setTranslationY(0f);
            return;
        }
        view.setAlpha(0f);
        view.setRotationX(-20f);
        view.setTranslationY(14f * density);
        view.animate()
                .alpha(1f)
                .rotationX(0f)
                .translationY(0f)
                .setStartDelay(Math.min(staggerIndex, 6) * 35L)
                .setDuration(320L)
                .setInterpolator(new OvershootInterpolator(1.05f))
                .start();
    }

    public static void animatePairFlip(View card, Runnable midpointAction) {
        float density = card.getResources().getDisplayMetrics().density;
        card.setCameraDistance(9000f * density);
        card.performHapticFeedback(HapticFeedbackConstants.CONFIRM);
        if (!ValueAnimator.areAnimatorsEnabled()) {
            if (midpointAction != null) midpointAction.run();
            return;
        }
        card.animate()
                .rotationY(90f)
                .scaleX(1.04f)
                .scaleY(1.04f)
                .setDuration(190L)
                .setInterpolator(new AccelerateInterpolator())
                .setListener(new AnimatorListenerAdapter() {
                    @Override public void onAnimationEnd(Animator animation) {
                        card.animate().setListener(null);
                        if (midpointAction != null) midpointAction.run();
                        card.setRotationY(-90f);
                        card.animate()
                                .rotationY(0f)
                                .scaleX(1f)
                                .scaleY(1f)
                                .setDuration(280L)
                                .setInterpolator(new OvershootInterpolator(1.25f))
                                .start();
                    }
                })
                .start();
    }

    public static void animateErrorRecoil(View view) {
        if (!ValueAnimator.areAnimatorsEnabled()) return;
        float density = view.getResources().getDisplayMetrics().density;
        ObjectAnimator.ofFloat(view, View.TRANSLATION_X, 0f, -10f * density, 10f * density, -6f * density, 4f * density, 0f)
                .setDuration(260L)
                .start();
    }

    public static Dialog showIncoming3DSheet(
            Activity activity,
            String title,
            String detail,
            String acceptLabel,
            Runnable onAccept,
            Runnable onDecline
    ) {
        float density = activity.getResources().getDisplayMetrics().density;
        int dp8 = (int) (8 * density);
        int dp16 = (int) (16 * density);
        int dp20 = (int) (20 * density);

        Dialog dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        if (dialog.getWindow() != null) {
            dialog.getWindow().setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            dialog.getWindow().setDimAmount(0.68f);
        }

        LinearLayout sheet = new LinearLayout(activity);
        sheet.setOrientation(LinearLayout.VERTICAL);
        sheet.setPadding(dp20, dp20, dp20, dp20);
        styleSurface(sheet, 0xff1b232b, 0xff32414e, 18, 12);

        TextView eyebrow = new TextView(activity);
        eyebrow.setText("INCOMING TRANSFER");
        eyebrow.setTextSize(10f);
        eyebrow.setLetterSpacing(0.14f);
        eyebrow.setTextColor(0xff82e3be);
        sheet.addView(eyebrow);

        TextView heading = new TextView(activity);
        heading.setText(title);
        heading.setTextSize(19f);
        heading.setTextColor(0xfff4f7f8);
        heading.setPadding(0, dp8 / 2, 0, dp8);
        sheet.addView(heading);

        TextView msg = new TextView(activity);
        msg.setText(detail);
        msg.setTextSize(13f);
        msg.setTextColor(0xffa4b2b9);
        msg.setPadding(0, 0, 0, dp20);
        sheet.addView(msg);

        LinearLayout actions = new LinearLayout(activity);
        actions.setGravity(Gravity.END);

        Button decline = new Button(activity);
        decline.setText("Decline");
        decline.setAllCaps(false);
        decline.setTextColor(0xffd6e0e3);
        styleSurface(decline, 0xff283239, 0, 10, 0);
        decline.setPadding(dp16, dp8, dp16, dp8);

        Button accept = new Button(activity);
        accept.setText(acceptLabel);
        accept.setAllCaps(false);
        accept.setTextColor(0xff102019);
        styleSurface(accept, 0xff82e3be, 0, 10, 2);
        accept.setPadding(dp16, dp8, dp16, dp8);

        LinearLayout.LayoutParams gap = new LinearLayout.LayoutParams(-2, -2);
        gap.rightMargin = dp8;
        actions.addView(decline, gap);
        actions.addView(accept);
        sheet.addView(actions);

        dialog.setContentView(sheet, new ViewGroup.LayoutParams((int) (320 * density), -2));
        final boolean[] handled = {false};

        Runnable dismissWithTilt = () -> {
            if (!ValueAnimator.areAnimatorsEnabled()) {
                dialog.dismiss();
                return;
            }
            sheet.animate()
                    .alpha(0f)
                    .rotationX(-12f)
                    .translationY(24f * density)
                    .scaleX(0.94f)
                    .scaleY(0.94f)
                    .setDuration(180L)
                    .setInterpolator(new AccelerateInterpolator())
                    .withEndAction(dialog::dismiss)
                    .start();
        };

        decline.setOnClickListener(v -> {
            if (handled[0]) return;
            handled[0] = true;
            dismissWithTilt.run();
            if (onDecline != null) onDecline.run();
        });
        accept.setOnClickListener(v -> {
            if (handled[0]) return;
            handled[0] = true;
            dismissWithTilt.run();
            if (onAccept != null) onAccept.run();
        });
        dialog.setOnCancelListener(d -> {
            if (handled[0]) return;
            handled[0] = true;
            if (onDecline != null) onDecline.run();
        });

        dialog.show();
        if (ValueAnimator.areAnimatorsEnabled()) {
            sheet.setAlpha(0f);
            sheet.setRotationX(16f);
            sheet.setTranslationY(28f * density);
            sheet.setScaleX(0.92f);
            sheet.setScaleY(0.92f);
            sheet.animate()
                    .alpha(1f)
                    .rotationX(0f)
                    .translationY(0f)
                    .scaleX(1f)
                    .scaleY(1f)
                    .setDuration(300L)
                    .setInterpolator(new DecelerateInterpolator(1.6f))
                    .start();
        }
        return dialog;
    }
}
