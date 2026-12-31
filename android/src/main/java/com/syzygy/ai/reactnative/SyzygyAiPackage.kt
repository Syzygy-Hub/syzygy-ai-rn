package com.syzygy.ai.reactnative

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

/** Has no modules or views: React Native creating it is what switches the key guard on. */
class SyzygyAiPackage : ReactPackage {
  init {
    KeepApiKeyOnItsServer.install()
  }

  override fun createViewManagers(
    reactContext: ReactApplicationContext
  ): List<ViewManager<in Nothing, in Nothing>> = emptyList()
}
