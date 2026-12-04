<script setup>
import { ref } from 'vue'
import Icon from './Icon.vue'
defineProps({ busy: Boolean, error: String })
const emit = defineEmits(['submit', 'clear-error'])
const mode = ref('login')
const name = ref(''); const email = ref(''); const password = ref(''); const showPassword = ref(false); const notice = ref(false)
function switchMode() { mode.value = mode.value === 'login' ? 'register' : 'login'; password.value = ''; notice.value = false; emit('clear-error') }
function submit() { notice.value = false; emit('submit', { mode: mode.value, name: name.value.trim(), email: email.value.trim(), password: password.value }) }
</script>
<template>
  <div class="auth-page">
    <header class="auth-header"><a class="brand" href="/" aria-label="喵飞首页"><span class="brand-mark"><Icon name="voice" :size="21" /></span><span>喵飞<span class="brand-latin">MIAOFEI</span></span></a><span class="auth-header-label">直播控制系统</span></header>
    <main class="auth-main">
      <section class="auth-story" aria-label="产品介绍">
        <div class="eyebrow"><span class="tiny-dot"></span> YOUR VOICE. EVERYWHERE.</div>
        <h1>让每一场讲述，<br><span>从容发生。</span></h1>
        <p>内容、声音与设备，在此连接。<br>一个工作空间，掌握您的直播现场。</p>
        <figure class="auth-visual" aria-hidden="true"><div class="sound-sculpture"><div class="sculpture-orbit orbit-one"></div><div class="sculpture-orbit orbit-two"></div><div class="sculpture-orbit orbit-three"></div><div class="sound-core"><i v-for="n in 9" :key="n" :style="{ '--n': n }"></i></div></div><figcaption class="sculpture-label">Designed for your next live.</figcaption></figure>
        <div class="story-footnote"><Icon name="shield" :size="16" /><span>独立的账号，专属的工作空间。</span></div>
      </section>
      <section class="auth-card" aria-labelledby="auth-title">
        <div class="auth-card-top"><span class="small-wordmark">MIAOFEI ACCOUNT</span><h2 id="auth-title">{{ mode === 'login' ? '欢迎回来。' : '从这里，开始。' }}</h2><p>{{ mode === 'login' ? '登录，继续您的精彩讲述。' : '创建账号，拥有您的专属直播空间。' }}</p></div>
        <form @submit.prevent="submit">
          <label v-if="mode === 'register'" class="field"><span>您的称呼</span><input v-model="name" name="name" autocomplete="name" required maxlength="80" placeholder="我们该如何称呼您" :disabled="busy" /></label>
          <label class="field"><span>电子邮箱</span><input v-model="email" name="email" type="email" autocomplete="email" required maxlength="254" placeholder="name@example.com" :disabled="busy" /></label>
          <label class="field"><span>密码</span><span class="password-input"><input v-model="password" name="password" :type="showPassword ? 'text' : 'password'" :autocomplete="mode === 'login' ? 'current-password' : 'new-password'" required :minlength="mode === 'register' ? 10 : undefined" maxlength="128" :placeholder="mode === 'login' ? '输入您的密码' : '至少 10 位字符'" :disabled="busy" /><button type="button" :aria-label="showPassword ? '隐藏密码' : '显示密码'" :aria-pressed="showPassword" @click="showPassword = !showPassword"><Icon name="eye" :size="18" /></button></span></label>
          <div v-if="mode === 'login'" class="auth-options"><button type="button" class="text-button" @click="notice = !notice">忘记密码？</button></div>
          <p v-if="notice" class="inline-notice" role="status">当前环境尚未配置邮件找回服务。请联系系统管理员处理账号恢复。</p>
          <p v-if="error" class="form-error" role="alert">{{ error }}</p>
          <button class="button primary auth-submit" :disabled="busy" type="submit"><span>{{ busy ? '正在处理…' : mode === 'login' ? '登录工作空间' : '创建我的账号' }}</span><Icon v-if="!busy" name="arrow" :size="18" /><span v-else class="spinner"></span></button>
        </form>
        <p class="auth-switch">{{ mode === 'login' ? '第一次来到喵飞？' : '已经有账号了？' }} <button class="text-button" :disabled="busy" @click="switchMode">{{ mode === 'login' ? '创建账号' : '立即登录' }} <span aria-hidden="true">↗</span></button></p>
        <div class="auth-privacy"><Icon name="lock" :size="15" /><p>您的内容和设置仅属于您的账号。<br>注册后从一个干净的工作空间开始。</p></div>
      </section>
    </main>
    <footer class="auth-footer"><span>© {{ new Date().getFullYear() }} 喵飞 Miaofei</span><span>让技术安静，让表达出彩。</span></footer>
  </div>
</template>
