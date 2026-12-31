package com.syzygy.ai.reactnative

import com.facebook.react.modules.network.NetworkingModule
import okhttp3.Interceptor
import okhttp3.Response

/**
 * React Native on Android follows redirects and keeps custom headers, so an API key could be
 * sent on to another server. This removes every header whose name contains `token`, `secret`,
 * `key`, `auth` or `cookie` from any request whose scheme, host or port differs from the one the
 * app asked for. (`Authorization` is already removed by OkHttp, and on iOS React Native drops all
 * headers when it follows a redirect.)
 *
 * The body is not touched: a 307 or 308 redirect still resends it to the new address.
 *
 * It switches itself on when the app starts. React Native has one slot for a custom network
 * client, so an app that calls `NetworkingModule.setCustomClientBuilder` itself replaces it.
 * To keep both, add this object in your builder:
 *
 * ```
 * NetworkingModule.setCustomClientBuilder { builder ->
 *   builder.addNetworkInterceptor(KeepApiKeyOnItsServer)
 *   // your own settings
 * }
 * ```
 */
object KeepApiKeyOnItsServer : Interceptor {
  private val secretNames = listOf("token", "secret", "key", "auth", "cookie")

  /** Takes React Native's custom client slot. Called for you by [SyzygyAiPackage]. */
  fun install() {
    NetworkingModule.setCustomClientBuilder { builder -> builder.addNetworkInterceptor(this) }
  }

  override fun intercept(chain: Interceptor.Chain): Response {
    val asked = chain.call().request().url
    val request = chain.request()
    val going = request.url
    if (asked.scheme == going.scheme && asked.host == going.host && asked.port == going.port) {
      return chain.proceed(request)
    }
    val stripped = request.newBuilder()
    request.headers
      .names()
      .filter { name -> secretNames.any { name.contains(it, ignoreCase = true) } }
      .forEach { stripped.removeHeader(it) }
    return chain.proceed(stripped.build())
  }
}
