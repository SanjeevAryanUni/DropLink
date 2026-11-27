package app.droplink;

import android.animation.ValueAnimator;
import android.content.Context;
import android.opengl.GLES20;
import android.opengl.GLSurfaceView;
import android.opengl.Matrix;
import android.view.MotionEvent;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.nio.ShortBuffer;

import javax.microedition.khronos.egl.EGLConfig;
import javax.microedition.khronos.opengles.GL10;

/**
 * Hardware-accelerated OpenGL ES 2.0 3D link stage mirroring DropLink's desktop topology:
 * floating Workstation and Phone 3D meshes, touch-orbit parallax, speed-reactive packet stream,
 * pairing spin, and completion/error shockwaves.
 */
public class DropLink3DView extends GLSurfaceView {
    public static final int STATE_IDLE = 0;
    public static final int STATE_PENDING = 1;
    public static final int STATE_TRANSFERRING = 2;

    private final StageRenderer renderer;
    private float lastTouchX;
    private float lastTouchY;
    private boolean userPaused = false;

    public DropLink3DView(Context context) {
        super(context);
        setEGLContextClientVersion(2);
        setEGLConfigChooser(8, 8, 8, 8, 16, 0);
        renderer = new StageRenderer();
        setRenderer(renderer);
        updateRenderMode();
    }

    public void setPaused(boolean paused) {
        userPaused = paused;
        renderer.paused = paused;
        updateRenderMode();
        if (paused) requestRender();
    }

    public boolean isPaused() {
        return userPaused;
    }

    public void updateRenderMode() {
        boolean animEnabled = ValueAnimator.areAnimatorsEnabled() && !userPaused;
        setRenderMode(animEnabled ? RENDERMODE_CONTINUOUSLY : RENDERMODE_WHEN_DIRTY);
        if (!animEnabled) requestRender();
    }

    public void setConnected(boolean connected) {
        renderer.connected = connected;
        requestRender();
    }

    public void setTransferState(int state, boolean uploadToComputer, float progress, long speedBps) {
        renderer.transferState = state;
        renderer.uploadDirection = uploadToComputer;
        renderer.progress = Math.max(0f, Math.min(1f, progress));
        renderer.speedBps = Math.max(0L, speedBps);
        requestRender();
    }

    public void triggerComplete(boolean uploadToComputer) {
        renderer.transferState = STATE_IDLE;
        renderer.shockwave = 1f;
        renderer.shockwaveTargetX = uploadToComputer ? -1.45f : 1.45f;
        renderer.shockwaveIsError = false;
        if (!uploadToComputer) renderer.phoneHop = 0.24f;
        requestRender();
    }

    public void triggerError() {
        renderer.transferState = STATE_IDLE;
        renderer.shockwave = 0.9f;
        renderer.shockwaveTargetX = 1.45f;
        renderer.shockwaveIsError = true;
        renderer.errorShake = 1f;
        requestRender();
    }

    public void triggerPairSuccess() {
        renderer.pairSpin = 1f;
        renderer.shockwave = 1f;
        renderer.shockwaveTargetX = 0f;
        renderer.shockwaveIsError = false;
        requestRender();
    }

    public void triggerClipboardPulse() {
        renderer.clipboardPulse = 1f;
        requestRender();
    }

    @Override
    public boolean onTouchEvent(MotionEvent event) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                lastTouchX = event.getX();
                lastTouchY = event.getY();
                renderer.touchActive = true;
                if (getParent() != null) getParent().requestDisallowInterceptTouchEvent(true);
                return true;
            case MotionEvent.ACTION_MOVE:
                float dx = event.getX() - lastTouchX;
                float dy = event.getY() - lastTouchY;
                lastTouchX = event.getX();
                lastTouchY = event.getY();
                renderer.targetYaw = clamp(renderer.targetYaw + dx * 0.22f, -30f, 30f);
                renderer.targetPitch = clamp(renderer.targetPitch + dy * 0.14f, -15f, 15f);
                requestRender();
                return true;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                renderer.touchActive = false;
                renderer.targetYaw = 0f;
                renderer.targetPitch = 0f;
                if (getParent() != null) getParent().requestDisallowInterceptTouchEvent(false);
                requestRender();
                return true;
            default:
                return super.onTouchEvent(event);
        }
    }

    private static float clamp(float val, float min, float max) {
        return Math.max(min, Math.min(max, val));
    }

    private static final class StageRenderer implements Renderer {
        private static final String VERT_SRC =
                "uniform mat4 uMVP;" +
                "uniform mat4 uModel;" +
                "attribute vec3 aPos;" +
                "attribute vec3 aNorm;" +
                "varying vec3 vNorm;" +
                "void main(){" +
                "  vNorm = normalize((uModel * vec4(aNorm, 0.0)).xyz);" +
                "  gl_Position = uMVP * vec4(aPos, 1.0);" +
                "}";

        private static final String FRAG_SRC =
                "precision mediump float;" +
                "uniform vec4 uColor;" +
                "uniform float uGlow;" +
                "varying vec3 vNorm;" +
                "void main(){" +
                "  vec3 lightDir = normalize(vec3(0.45, 0.85, 0.75));" +
                "  float diff = max(dot(normalize(vNorm), lightDir), 0.15);" +
                "  vec3 rgb = uColor.rgb * (diff * 0.82 + 0.28 + uGlow);" +
                "  gl_FragColor = vec4(rgb, uColor.a);" +
                "}";

        private static final int PACKET_COUNT = 24;
        private static final int GRID_LINES = 14;

        private int program;
        private int uMVP;
        private int uModel;
        private int uColor;
        private int uGlow;
        private int aPos;
        private int aNorm;

        private FloatBuffer cubeBuffer;
        private ShortBuffer cubeIndexBuffer;
        private FloatBuffer gridBuffer;
        private FloatBuffer arcBuffer;
        private FloatBuffer ringBuffer;

        private final float[] proj = new float[16];
        private final float[] view = new float[16];
        private final float[] vp = new float[16];
        private final float[] model = new float[16];
        private final float[] mvp = new float[16];

        volatile boolean paused = false;
        volatile boolean connected = false;
        volatile int transferState = STATE_IDLE;
        volatile boolean uploadDirection = false;
        volatile float progress = 0f;
        volatile long speedBps = 0L;
        volatile float shockwave = 0f;
        volatile float shockwaveTargetX = 0f;
        volatile boolean shockwaveIsError = false;
        volatile float phoneHop = 0f;
        volatile float errorShake = 0f;
        volatile float pairSpin = 0f;
        volatile float clipboardPulse = 0f;
        volatile boolean touchActive = false;
        volatile float targetYaw = 0f;
        volatile float targetPitch = 0f;

        private float yaw = 0f;
        private float pitch = 0f;
        private float timeSec = 0f;
        private long lastNs = 0L;

        @Override
        public void onSurfaceCreated(GL10 gl, EGLConfig config) {
            GLES20.glClearColor(0.068f, 0.088f, 0.110f, 1.0f);
            GLES20.glEnable(GLES20.GL_DEPTH_TEST);
            GLES20.glEnable(GLES20.GL_BLEND);
            GLES20.glBlendFunc(GLES20.GL_SRC_ALPHA, GLES20.GL_ONE_MINUS_SRC_ALPHA);

            int vs = compileShader(GLES20.GL_VERTEX_SHADER, VERT_SRC);
            int fs = compileShader(GLES20.GL_FRAGMENT_SHADER, FRAG_SRC);
            program = GLES20.glCreateProgram();
            GLES20.glAttachShader(program, vs);
            GLES20.glAttachShader(program, fs);
            GLES20.glLinkProgram(program);

            uMVP = GLES20.glGetUniformLocation(program, "uMVP");
            uModel = GLES20.glGetUniformLocation(program, "uModel");
            uColor = GLES20.glGetUniformLocation(program, "uColor");
            uGlow = GLES20.glGetUniformLocation(program, "uGlow");
            aPos = GLES20.glGetAttribLocation(program, "aPos");
            aNorm = GLES20.glGetAttribLocation(program, "aNorm");

            initGeometry();
            lastNs = System.nanoTime();
        }

        @Override
        public void onSurfaceChanged(GL10 gl, int width, int height) {
            GLES20.glViewport(0, 0, Math.max(1, width), Math.max(1, height));
            float aspect = (float) Math.max(1, width) / (float) Math.max(1, height);
            Matrix.perspectiveM(proj, 0, 38f, aspect, 0.2f, 30f);
        }

        @Override
        public void onDrawFrame(GL10 gl) {
            long now = System.nanoTime();
            float dt = Math.min(0.05f, Math.max(0.001f, (now - lastNs) / 1_000_000_000f));
            lastNs = now;

            boolean animate = !paused && ValueAnimator.areAnimatorsEnabled();
            if (animate) timeSec += dt;

            yaw += (targetYaw - yaw) * 0.12f;
            pitch += (targetPitch - pitch) * 0.12f;
            if (pairSpin > 0f) pairSpin = Math.max(0f, pairSpin - dt * 1.4f);
            if (shockwave > 0f) shockwave = Math.max(0f, shockwave - dt * 1.5f);
            if (phoneHop > 0f) phoneHop = Math.max(0f, phoneHop - dt * 0.9f);
            if (errorShake > 0f) errorShake = Math.max(0f, errorShake - dt * 3.2f);
            if (clipboardPulse > 0f) clipboardPulse = Math.max(0f, clipboardPulse - dt * 1.15f);

            GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT | GLES20.GL_DEPTH_BUFFER_BIT);
            GLES20.glUseProgram(program);

            Matrix.setLookAtM(view, 0, 0f, 1.05f, 5.2f, 0f, 0f, 0f, 0f, 1f, 0f);
            Matrix.rotateM(view, 0, pitch, 1f, 0f, 0f);
            Matrix.rotateM(view, 0, yaw, 0f, 1f, 0f);
            Matrix.multiplyMM(vp, 0, proj, 0, view, 0);

            drawLines(gridBuffer, GRID_LINES * 4, 0.16f, 0.22f, 0.26f, 0.42f);

            float bob = animate ? (float) Math.sin(timeSec * 1.5f) * 0.045f : 0f;
            drawWorkstation(-1.45f, bob);
            drawPhone(1.45f, -bob);

            drawLines(arcBuffer, 32, connected ? 0.51f : 0.35f, connected ? 0.89f : 0.42f, connected ? 0.74f : 0.48f,
                    transferState == STATE_TRANSFERRING ? 0.75f : 0.28f);

            drawPackets(animate);
            drawShockwave();
        }

        private void drawWorkstation(float x, float y) {
            // Base plinth
            Matrix.setIdentityM(model, 0);
            Matrix.translateM(model, 0, x, y - 0.32f, 0f);
            Matrix.rotateM(model, 0, 16f, 0f, 1f, 0f);
            Matrix.scaleM(model, 0, 0.98f, 0.08f, 0.70f);
            drawCube(0.15f, 0.19f, 0.24f, 1f, 0f);

            // Screen panel
            Matrix.setIdentityM(model, 0);
            Matrix.translateM(model, 0, x - 0.06f, y + 0.08f, -0.26f);
            Matrix.rotateM(model, 0, 16f, 0f, 1f, 0f);
            Matrix.rotateM(model, 0, -14f, 1f, 0f, 0f);
            Matrix.scaleM(model, 0, 0.95f, 0.64f, 0.06f);
            drawCube(0.12f, 0.15f, 0.20f, 1f, 0.05f);

            // Mint status bar
            Matrix.setIdentityM(model, 0);
            Matrix.translateM(model, 0, x - 0.05f, y + 0.08f, -0.21f);
            Matrix.rotateM(model, 0, 16f, 0f, 1f, 0f);
            Matrix.rotateM(model, 0, -14f, 1f, 0f, 0f);
            Matrix.scaleM(model, 0, 0.40f, 0.035f, 0.02f);
            drawCube(0.51f, 0.89f, 0.74f, 1f, 0.55f);
        }

        private void drawPhone(float x, float y) {
            float shakeX = errorShake > 0f ? (float) Math.sin(errorShake * 34f) * 0.08f : 0f;
            float spinDeg = pairSpin * 360f;

            Matrix.setIdentityM(model, 0);
            Matrix.translateM(model, 0, x + shakeX, y + phoneHop, 0.08f);
            Matrix.rotateM(model, 0, -18f + spinDeg, 0f, 1f, 0f);
            Matrix.scaleM(model, 0, 0.52f, 0.92f, 0.075f);
            drawCube(0.14f, 0.18f, 0.23f, 1f, 0.06f);

            // Screen glass
            Matrix.setIdentityM(model, 0);
            Matrix.translateM(model, 0, x + shakeX, y + phoneHop, 0.10f);
            Matrix.rotateM(model, 0, -18f + spinDeg, 0f, 1f, 0f);
            Matrix.scaleM(model, 0, 0.44f, 0.82f, 0.04f);
            if (connected) {
                drawCube(0.08f, 0.20f, 0.18f, 1f, 0.22f);
            } else {
                drawCube(0.09f, 0.12f, 0.15f, 1f, 0.04f);
            }

            // Status strip
            Matrix.setIdentityM(model, 0);
            Matrix.translateM(model, 0, x + shakeX, y + 0.30f + phoneHop, 0.125f);
            Matrix.rotateM(model, 0, -18f + spinDeg, 0f, 1f, 0f);
            Matrix.scaleM(model, 0, 0.20f, 0.03f, 0.02f);
            if (connected) {
                drawCube(0.51f, 0.89f, 0.74f, 1f, 0.65f);
            } else {
                drawCube(0.45f, 0.50f, 0.54f, 0.8f, 0.1f);
            }
        }

        private void drawPackets(boolean animate) {
            int count = transferState == STATE_TRANSFERRING ? PACKET_COUNT : (clipboardPulse > 0f ? 12 : (connected ? 6 : 0));
            if (count == 0) return;

            float speedNorm = transferState == STATE_TRANSFERRING
                    ? (float) Math.min(1.6, 0.4 + Math.log10(Math.max(1.0, speedBps / 1024.0)) * 0.24)
                    : (clipboardPulse > 0f ? 1.5f : 0.22f);
            float dir = (uploadDirection && clipboardPulse <= 0f) ? 1f : -1f; // upload: phone (+1.45) -> desktop (-1.45)

            float r = clipboardPulse > 0f ? 0.42f : (transferState == STATE_PENDING ? 0.95f : (uploadDirection ? 0.42f : 0.51f));
            float g = clipboardPulse > 0f ? 0.85f : (transferState == STATE_PENDING ? 0.79f : (uploadDirection ? 0.85f : 0.89f));
            float b = clipboardPulse > 0f ? 1.00f : (transferState == STATE_PENDING ? 0.49f : (uploadDirection ? 1.00f : 0.74f));

            for (int i = 0; i < count; i++) {
                float t = ((float) i / count + (animate ? timeSec * speedNorm * dir : 0f)) % 1f;
                if (t < 0f) t += 1f;
                float u = 1f - t;
                float px = u * u * (-1.10f) + 2f * u * t * 0f + t * t * 1.15f;
                float py = u * u * 0.06f + 2f * u * t * 0.82f + t * t * 0.06f;
                float pz = u * u * 0f + 2f * u * t * 0.28f + t * t * 0f;

                Matrix.setIdentityM(model, 0);
                Matrix.translateM(model, 0, px, py, pz);
                Matrix.rotateM(model, 0, timeSec * 120f + i * 24f, 0.4f, 1f, 0.3f);
                float scale = transferState == STATE_TRANSFERRING ? 0.085f : 0.055f;
                Matrix.scaleM(model, 0, scale, scale, scale);
                drawCube(r, g, b, 0.95f, 0.7f);
            }
        }

        private void drawShockwave() {
            if (shockwave <= 0f && transferState != STATE_PENDING) return;
            float prog = shockwave > 0f ? (1f - shockwave) : (timeSec * 0.8f % 1f);
            float alpha = shockwave > 0f ? shockwave * 0.85f : (1f - prog) * 0.55f;
            float rx = shockwave > 0f ? shockwaveTargetX : 0f;
            float s = 0.5f + prog * 1.45f;

            Matrix.setIdentityM(model, 0);
            Matrix.translateM(model, 0, rx, -0.35f, 0f);
            Matrix.scaleM(model, 0, s, 1f, s);
            Matrix.multiplyMM(mvp, 0, vp, 0, model, 0);
            GLES20.glUniformMatrix4fv(uMVP, 1, false, mvp, 0);
            GLES20.glUniformMatrix4fv(uModel, 1, false, model, 0);
            if (shockwaveIsError) {
                GLES20.glUniform4f(uColor, 0.88f, 0.48f, 0.48f, alpha);
            } else if (transferState == STATE_PENDING && shockwave <= 0f) {
                GLES20.glUniform4f(uColor, 0.95f, 0.79f, 0.49f, alpha);
            } else {
                GLES20.glUniform4f(uColor, 0.51f, 0.89f, 0.74f, alpha);
            }
            GLES20.glUniform1f(uGlow, 0.6f);

            ringBuffer.position(0);
            GLES20.glEnableVertexAttribArray(aPos);
            GLES20.glVertexAttribPointer(aPos, 3, GLES20.GL_FLOAT, false, 12, ringBuffer);
            GLES20.glDisableVertexAttribArray(aNorm);
            GLES20.glVertexAttrib3f(aNorm, 0f, 1f, 0f);
            GLES20.glLineWidth(3.5f);
            GLES20.glDrawArrays(GLES20.GL_LINE_LOOP, 0, 32);
        }

        private void drawCube(float r, float g, float b, float a, float glow) {
            Matrix.multiplyMM(mvp, 0, vp, 0, model, 0);
            GLES20.glUniformMatrix4fv(uMVP, 1, false, mvp, 0);
            GLES20.glUniformMatrix4fv(uModel, 1, false, model, 0);
            GLES20.glUniform4f(uColor, r, g, b, a);
            GLES20.glUniform1f(uGlow, glow);

            cubeBuffer.position(0);
            GLES20.glEnableVertexAttribArray(aPos);
            GLES20.glVertexAttribPointer(aPos, 3, GLES20.GL_FLOAT, false, 24, cubeBuffer);
            cubeBuffer.position(3);
            GLES20.glEnableVertexAttribArray(aNorm);
            GLES20.glVertexAttribPointer(aNorm, 3, GLES20.GL_FLOAT, false, 24, cubeBuffer);
            cubeIndexBuffer.position(0);
            GLES20.glDrawElements(GLES20.GL_TRIANGLES, 36, GLES20.GL_UNSIGNED_SHORT, cubeIndexBuffer);
        }

        private void drawLines(FloatBuffer buf, int vertexCount, float r, float g, float b, float a) {
            Matrix.setIdentityM(model, 0);
            Matrix.multiplyMM(mvp, 0, vp, 0, model, 0);
            GLES20.glUniformMatrix4fv(uMVP, 1, false, mvp, 0);
            GLES20.glUniformMatrix4fv(uModel, 1, false, model, 0);
            GLES20.glUniform4f(uColor, r, g, b, a);
            GLES20.glUniform1f(uGlow, 0.2f);
            buf.position(0);
            GLES20.glEnableVertexAttribArray(aPos);
            GLES20.glVertexAttribPointer(aPos, 3, GLES20.GL_FLOAT, false, 12, buf);
            GLES20.glDisableVertexAttribArray(aNorm);
            GLES20.glVertexAttrib3f(aNorm, 0f, 1f, 0f);
            GLES20.glLineWidth(2f);
            GLES20.glDrawArrays(GLES20.GL_LINES, 0, vertexCount);
        }

        private void initGeometry() {
            // 24 vertices (pos x,y,z + norm nx,ny,nz) for lit faceted cube
            float[] cube = {
                // Front
                -0.5f, -0.5f,  0.5f,  0, 0, 1,   0.5f, -0.5f,  0.5f,  0, 0, 1,
                 0.5f,  0.5f,  0.5f,  0, 0, 1,  -0.5f,  0.5f,  0.5f,  0, 0, 1,
                // Back
                 0.5f, -0.5f, -0.5f,  0, 0,-1,  -0.5f, -0.5f, -0.5f,  0, 0,-1,
                -0.5f,  0.5f, -0.5f,  0, 0,-1,   0.5f,  0.5f, -0.5f,  0, 0,-1,
                // Left
                -0.5f, -0.5f, -0.5f, -1, 0, 0,  -0.5f, -0.5f,  0.5f, -1, 0, 0,
                -0.5f,  0.5f,  0.5f, -1, 0, 0,  -0.5f,  0.5f, -0.5f, -1, 0, 0,
                // Right
                 0.5f, -0.5f,  0.5f,  1, 0, 0,   0.5f, -0.5f, -0.5f,  1, 0, 0,
                 0.5f,  0.5f, -0.5f,  1, 0, 0,   0.5f,  0.5f,  0.5f,  1, 0, 0,
                // Top
                -0.5f,  0.5f,  0.5f,  0, 1, 0,   0.5f,  0.5f,  0.5f,  0, 1, 0,
                 0.5f,  0.5f, -0.5f,  0, 1, 0,  -0.5f,  0.5f, -0.5f,  0, 1, 0,
                // Bottom
                -0.5f, -0.5f, -0.5f,  0,-1, 0,   0.5f, -0.5f, -0.5f,  0,-1, 0,
                 0.5f, -0.5f,  0.5f,  0,-1, 0,  -0.5f, -0.5f,  0.5f,  0,-1, 0
            };
            short[] idx = {
                 0, 1, 2,  0, 2, 3,   4, 5, 6,  4, 6, 7,
                 8, 9,10,  8,10,11,  12,13,14, 12,14,15,
                16,17,18, 16,18,19,  20,21,22, 20,22,23
            };
            cubeBuffer = toFloatBuffer(cube);
            cubeIndexBuffer = toShortBuffer(idx);

            // Grid floor
            float[] grid = new float[GRID_LINES * 4 * 3];
            int p = 0;
            float half = 3.2f;
            float y = -0.62f;
            for (int i = 0; i < GRID_LINES; i++) {
                float off = -half + (2f * half * i) / (GRID_LINES - 1);
                grid[p++] = off; grid[p++] = y; grid[p++] = -half * 0.6f;
                grid[p++] = off; grid[p++] = y; grid[p++] =  half * 0.6f;
                float z = -half * 0.6f + (1.2f * half * i) / (GRID_LINES - 1);
                grid[p++] = -half; grid[p++] = y; grid[p++] = z;
                grid[p++] =  half; grid[p++] = y; grid[p++] = z;
            }
            gridBuffer = toFloatBuffer(grid);

            // Curved bridge segments
            float[] arc = new float[32 * 3];
            for (int i = 0; i < 16; i++) {
                float t0 = (float) i / 16f;
                float t1 = (float) (i + 1) / 16f;
                putArcPoint(arc, i * 6, t0);
                putArcPoint(arc, i * 6 + 3, t1);
            }
            arcBuffer = toFloatBuffer(arc);

            // Shockwave circle
            float[] ring = new float[32 * 3];
            for (int i = 0; i < 32; i++) {
                double ang = (Math.PI * 2.0 * i) / 32.0;
                ring[i * 3] = (float) Math.cos(ang) * 0.6f;
                ring[i * 3 + 1] = 0f;
                ring[i * 3 + 2] = (float) Math.sin(ang) * 0.6f;
            }
            ringBuffer = toFloatBuffer(ring);
        }

        private static void putArcPoint(float[] dst, int offset, float t) {
            float u = 1f - t;
            dst[offset] = u * u * (-1.10f) + t * t * 1.15f;
            dst[offset + 1] = u * u * 0.06f + 2f * u * t * 0.82f + t * t * 0.06f;
            dst[offset + 2] = 2f * u * t * 0.28f;
        }

        private static FloatBuffer toFloatBuffer(float[] data) {
            FloatBuffer fb = ByteBuffer.allocateDirect(data.length * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
            fb.put(data).position(0);
            return fb;
        }

        private static ShortBuffer toShortBuffer(short[] data) {
            ShortBuffer sb = ByteBuffer.allocateDirect(data.length * 2).order(ByteOrder.nativeOrder()).asShortBuffer();
            sb.put(data).position(0);
            return sb;
        }

        private static int compileShader(int type, String src) {
            int id = GLES20.glCreateShader(type);
            GLES20.glShaderSource(id, src);
            GLES20.glCompileShader(id);
            return id;
        }
    }
}
