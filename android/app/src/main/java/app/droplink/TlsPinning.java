package app.droplink;

import android.util.Base64;

import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.Certificate;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * Configures HttpURLConnection/HttpsURLConnection with strict SHA-256 X.509 certificate pinning
 * against the DropLink desktop fingerprint embedded in QR pairing or LAN discovery.
 */
public final class TlsPinning {
    private TlsPinning() {}

    public static HttpURLConnection openConnection(String fullUrl, String expectedFingerprint) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(fullUrl).openConnection();
        if (conn instanceof HttpsURLConnection && expectedFingerprint != null && !expectedFingerprint.isEmpty()) {
            applyPin((HttpsURLConnection) conn, expectedFingerprint);
        }
        return conn;
    }

    public static void applyPin(HttpsURLConnection conn, String expectedFingerprint) throws Exception {
        byte[] expectedBytes = Base64.decode(expectedFingerprint, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);

        TrustManager[] tm = new TrustManager[]{
            new X509TrustManager() {
                @Override public void checkClientTrusted(X509Certificate[] chain, String authType) {}

                @Override public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                    if (chain == null || chain.length == 0) {
                        throw new CertificateException("Missing server certificate.");
                    }
                    try {
                        byte[] actual = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                        if (!MessageDigest.isEqual(actual, expectedBytes)) {
                            throw new CertificateException("Server certificate fingerprint mismatch.");
                        }
                    } catch (CertificateException ce) {
                        throw ce;
                    } catch (Exception e) {
                        throw new CertificateException("Failed to verify pinned certificate.", e);
                    }
                }

                @Override public X509Certificate[] getAcceptedIssuers() {
                    return new X509Certificate[0];
                }
            }
        };

        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, tm, new SecureRandom());
        conn.setSSLSocketFactory(ctx.getSocketFactory());

        HostnameVerifier verifier = (hostname, session) -> {
            try {
                Certificate[] certs = session.getPeerCertificates();
                if (certs == null || certs.length == 0) return false;
                byte[] actual = MessageDigest.getInstance("SHA-256").digest(certs[0].getEncoded());
                return MessageDigest.isEqual(actual, expectedBytes);
            } catch (Exception e) {
                return false;
            }
        };
        conn.setHostnameVerifier(verifier);
    }
}
