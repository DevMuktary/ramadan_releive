(function () {
  const bodyEl = document.body;
  const publicKey = (bodyEl && bodyEl.getAttribute('data-public-key')) || '';
  const goal = Number((bodyEl && bodyEl.getAttribute('data-goal')) || 1000000);
  const shareUrl = (bodyEl && bodyEl.getAttribute('data-share-url')) || window.location.origin;
  const RING_CIRCUMFERENCE = 2 * Math.PI * 25;

  let activeChannel = 'bank_transfer';
  let activeTransferRef = null;
  let activeDonationAmount = null;
  let pollIntervalId = null;
  let countdownIntervalId = null;

  const modal = document.getElementById('modal');
  const shareModal = document.getElementById('share-modal');
  const donationFeed = document.getElementById('donationFeed');
  const donationsControls = document.getElementById('donations-controls');
  const seeAllMainBtn = document.getElementById('btn-see-all-main');
  const loadMoreDonationsBtn = document.getElementById('btn-load-more-donations');
  const collapseDonationsBtn = document.getElementById('btn-collapse-donations');
  const donationsLoadStatus = document.getElementById('donations-load-error');
  let donationsExpanded = false;
  let donationsOffset = 0;
  let donationsLoading = false;
  const formStep = document.getElementById('donation-form-step');
  const transferStep = document.getElementById('transfer-details-step');
  const successStep = document.getElementById('success-message-step');
  const formError = document.getElementById('form-error');
  const transferStatusBar = document.getElementById('transfer-status-bar');
  const transferStatusText = document.getElementById('transfer-status-text');
  const successAmtEl = document.getElementById('success-confirmed-amt');
  const shareFeedbackEl = document.getElementById('share-feedback');

  const amtInput = document.getElementById('amt');
  const nameInput = document.getElementById('name');
  const commentInput = document.getElementById('comment');
  const submitBtn = document.getElementById('btn-submit-donation');
  const channelNote = document.getElementById('channel-note');

  function formatNaira(value) {
    const num = Number(value) || 0;
    return '₦' + num.toLocaleString('en-NG');
  }

  function timeAgo(dateString) {
    if (!dateString) return '';
    const date = new Date(dateString);
    if (Number.isNaN(date.getTime())) return '';
    const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
    if (seconds < 60) return 'Just now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + (minutes === 1 ? ' min ago' : ' mins ago');
    const hours = Math.floor(seconds / 3600);
    if (hours < 24) return hours + (hours === 1 ? ' hour ago' : ' hours ago');
    const days = Math.floor(seconds / 86400);
    if (days < 30) return days + (days === 1 ? ' day ago' : ' days ago');
    const months = Math.floor(days / 30);
    if (months < 12) return months + (months === 1 ? ' month ago' : ' months ago');
    const years = Math.floor(days / 365);
    return years + (years === 1 ? ' year ago' : ' years ago');
  }

  function hydrateTimestamps() {
    document.querySelectorAll('.time-ago').forEach((el) => {
      const raw = el.getAttribute('data-time');
      const formatted = timeAgo(raw);
      if (formatted) el.textContent = formatted;
    });
  }

  function clearTimers() {
    if (pollIntervalId) {
      clearInterval(pollIntervalId);
      pollIntervalId = null;
    }
    if (countdownIntervalId) {
      clearInterval(countdownIntervalId);
      countdownIntervalId = null;
    }
  }

  function showFormError(message) {
    formError.textContent = message;
    formError.classList.add('is-visible');
  }

  function setTransferStatus(stateClass, text) {
    if (!transferStatusBar || !transferStatusText) return;
    transferStatusBar.classList.remove('is-waiting', 'is-failed');
    if (stateClass) transferStatusBar.classList.add(stateClass);
    transferStatusText.textContent = text;
  }

  function clearErrors() {
    formError.textContent = '';
    formError.classList.remove('is-visible');
    setTransferStatus('', 'Single-use transfer account');
  }

  function showStep(stepName) {
    formStep.classList.toggle('is-hidden', stepName !== 'form');
    transferStep.classList.toggle('is-hidden', stepName !== 'transfer');
    successStep.classList.toggle('is-hidden', stepName !== 'success');
    if (stepName === 'success' && successAmtEl) {
      if (activeDonationAmount) {
        successAmtEl.textContent = formatNaira(activeDonationAmount) + ' confirmed';
        successAmtEl.classList.remove('is-hidden');
      } else {
        successAmtEl.classList.add('is-hidden');
      }
    }
  }

  function openModal() {
    clearTimers();
    clearErrors();
    activeTransferRef = null;
    activeDonationAmount = null;
    showStep('form');
    modal.classList.add('is-open');
    setTimeout(() => amtInput.focus(), 60);
  }

  function closeModal() {
    clearTimers();
    modal.classList.remove('is-open');
  }

  function openShareModal() {
    if (!shareModal) return;
    if (shareFeedbackEl) shareFeedbackEl.textContent = '';
    const shareText = "Let's support the Ramadan Relief Fund by Abu Hayyan to feed the needy. Every Naira counts.";
    const waLink = document.getElementById('share-whatsapp');
    const xLink = document.getElementById('share-x');
    const fbLink = document.getElementById('share-facebook');
    if (waLink) waLink.href = 'https://wa.me/?text=' + encodeURIComponent(shareText + ' ' + shareUrl);
    if (xLink) xLink.href = 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(shareText) + '&url=' + encodeURIComponent(shareUrl);
    if (fbLink) fbLink.href = 'https://www.facebook.com/sharer/sharer.php?u=' + encodeURIComponent(shareUrl);
    shareModal.classList.add('is-open');
  }

  function closeShareModal() {
    if (!shareModal) return;
    shareModal.classList.remove('is-open');
  }

  function buildDonationRow(d, highlightNew) {
    const item = document.createElement('div');
    item.className = highlightNew ? 'donation-item is-new' : 'donation-item';

    const iconBox = document.createElement('div');
    iconBox.className = 'd-icon';
    iconBox.appendChild(createSvgHeart());

    const info = document.createElement('div');
    info.className = 'd-info';

    const nameEl = document.createElement('span');
    nameEl.className = 'd-name';
    nameEl.textContent = d.donorName || 'Anonymous';

    const meta = document.createElement('div');
    meta.className = 'd-meta';

    const amtEl = document.createElement('span');
    amtEl.className = 'd-amount tabular-nums';
    amtEl.textContent = formatNaira(d.amount);

    const timeText = d.createdAt ? timeAgo(d.createdAt) : 'Just now';
    const sep = document.createTextNode(' · ' + timeText);
    meta.appendChild(amtEl);
    meta.appendChild(sep);

    info.appendChild(nameEl);
    info.appendChild(meta);

    if (d.comment) {
      const commentEl = document.createElement('div');
      commentEl.className = 'd-comment-text';
      commentEl.textContent = d.comment;
      info.appendChild(commentEl);
    }

    item.appendChild(iconBox);
    item.appendChild(info);
    return item;
  }

  async function fetchInlineDonations(reset) {
    if (!donationFeed || donationsLoading) return;
    donationsLoading = true;
    if (reset) {
      donationsOffset = 0;
    }
    if (donationsLoadStatus) {
      donationsLoadStatus.textContent = 'Loading donations...';
      donationsLoadStatus.classList.remove('is-hidden');
    }
    if (seeAllMainBtn) seeAllMainBtn.disabled = true;
    if (loadMoreDonationsBtn) loadMoreDonationsBtn.disabled = true;

    try {
      const res = await fetch('/donations?offset=' + donationsOffset + '&limit=50');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed');

      const rows = Array.isArray(data.donations) ? data.donations : [];
      if (reset) {
        donationFeed.replaceChildren();
      }
      rows.forEach((d) => {
        donationFeed.appendChild(buildDonationRow(d, false));
      });
      donationsOffset += rows.length;
      donationsExpanded = true;

      if (donationsLoadStatus) donationsLoadStatus.classList.add('is-hidden');
      if (seeAllMainBtn) seeAllMainBtn.classList.add('is-hidden');
      if (loadMoreDonationsBtn) loadMoreDonationsBtn.classList.toggle('is-hidden', !data.hasMore);
      if (collapseDonationsBtn) collapseDonationsBtn.classList.remove('is-hidden');
    } catch (_err) {
      if (donationsLoadStatus) {
        donationsLoadStatus.textContent = 'Could not load donations. Please try again.';
        donationsLoadStatus.classList.remove('is-hidden');
      }
    } finally {
      donationsLoading = false;
      if (seeAllMainBtn) seeAllMainBtn.disabled = false;
      if (loadMoreDonationsBtn) loadMoreDonationsBtn.disabled = false;
    }
  }

  function collapseInlineDonations() {
    if (!donationFeed) return;
    const items = [...donationFeed.querySelectorAll('.donation-item')];
    items.slice(5).forEach((el) => el.remove());
    donationsExpanded = false;
    donationsOffset = Math.min(5, items.length);
    if (seeAllMainBtn) seeAllMainBtn.classList.remove('is-hidden');
    if (loadMoreDonationsBtn) loadMoreDonationsBtn.classList.add('is-hidden');
    if (collapseDonationsBtn) collapseDonationsBtn.classList.add('is-hidden');
    if (donationsLoadStatus) donationsLoadStatus.classList.add('is-hidden');
  }

  function switchChannel(channel) {
    activeChannel = channel;
    clearErrors();
    document.querySelectorAll('.channel-tab').forEach((btn) => {
      const isSelected = btn.getAttribute('data-channel') === channel;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });

    if (channel === 'bank_transfer') {
      if (channelNote) channelNote.textContent = 'We generate a single-use account number you can transfer to from any bank app.';
      submitBtn.textContent = 'Get account number';
    } else {
      if (channelNote) channelNote.textContent = 'Pay using your debit card, USSD, or Paystack checkout.';
      submitBtn.textContent = 'Continue to card payment';
    }
  }

  function createSvgHeart() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z');
    svg.appendChild(path);
    return svg;
  }

  function prependDonationToFeed(data) {
    const feed = document.getElementById('donationFeed');
    const emptyState = document.getElementById('empty-feed-state');
    if (emptyState) emptyState.remove();

    feed.prepend(buildDonationRow(data, true));
    if (!donationsExpanded) {
      const items = feed.querySelectorAll('.donation-item');
      if (items.length > 5) {
        items[items.length - 1].remove();
      }
    } else {
      donationsOffset += 1;
    }

    const sidebarRecent = document.getElementById('sidebar-recent');
    if (sidebarRecent) {
      const row = document.createElement('div');
      row.className = 'sidebar-donor';

      const miniIcon = document.createElement('div');
      miniIcon.className = 'd-icon';
      miniIcon.appendChild(createSvgHeart());

      const miniInfo = document.createElement('div');
      miniInfo.className = 'sidebar-donor-info';

      const miniName = document.createElement('span');
      miniName.className = 'sidebar-donor-name';
      miniName.textContent = data.donorName || 'Anonymous';

      const miniAmt = document.createElement('span');
      miniAmt.className = 'sidebar-donor-amt tabular-nums';
      miniAmt.textContent = formatNaira(data.amount) + ' · Just now';

      miniInfo.appendChild(miniName);
      miniInfo.appendChild(miniAmt);
      row.appendChild(miniIcon);
      row.appendChild(miniInfo);
      sidebarRecent.prepend(row);

      const donors = sidebarRecent.querySelectorAll('.sidebar-donor');
      if (donors.length > 3) {
        donors[donors.length - 1].remove();
      }
    }
  }

  function updateMeter(totalRaised, totalCount) {
    const pct = Math.min(100, Math.max(0, (Number(totalRaised) / goal) * 100));
    const offset = RING_CIRCUMFERENCE * (1 - pct / 100);

    document.querySelectorAll('.live-amt').forEach((el) => {
      el.textContent = formatNaira(totalRaised);
    });
    document.querySelectorAll('.progress-ring-fill').forEach((el) => {
      el.style.strokeDashoffset = String(offset.toFixed(2));
    });
    document.querySelectorAll('.progress-ring-label').forEach((el) => {
      el.textContent = Math.round(pct) + '%';
    });
    if (typeof totalCount === 'number') {
      document.querySelectorAll('.live-count').forEach((el) => {
        el.textContent = totalCount + (totalCount === 1 ? ' donation' : ' donations');
      });
      const countEl = document.getElementById('count');
      if (countEl) countEl.textContent = String(totalCount);
      if (donationsControls) donationsControls.classList.toggle('is-hidden', totalCount <= 5);
    }
  }

  function startCountdown(expiresIso) {
    const timerEl = document.getElementById('transfer-countdown');
    const expiryMs = new Date(expiresIso).getTime();

    function tick() {
      const remaining = Math.max(0, Math.floor((expiryMs - Date.now()) / 1000));
      const mins = Math.floor(remaining / 60);
      const secs = remaining % 60;
      timerEl.textContent = String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0') + ' left';
      if (remaining === 0) {
        clearTimers();
        setTransferStatus('is-failed', 'Account expired — go back to retry');
      }
    }

    tick();
    countdownIntervalId = setInterval(tick, 1000);
  }

  async function checkDonationStatus(reference, isManual) {
    if (!reference) return;
    const verifyBtn = document.getElementById('btn-verify-transfer');
    if (isManual && verifyBtn) {
      verifyBtn.disabled = true;
      verifyBtn.textContent = 'Checking...';
      setTransferStatus('is-waiting', 'Checking for transfer...');
    }

    try {
      const res = await fetch('/donate/' + encodeURIComponent(reference) + '/status');
      const data = await res.json();

      if (data.status === 'success') {
        clearTimers();
        showStep('success');
        return;
      }

      if (data.status === 'failed') {
        clearTimers();
        setTransferStatus('is-failed', 'Payment could not be completed');
        return;
      }

      if (isManual) {
        setTransferStatus('is-waiting', 'Awaiting bank confirmation');
      }
    } catch (_err) {
      if (isManual) {
        setTransferStatus('is-failed', 'Connection issue — retrying automatically');
      }
    } finally {
      if (isManual && verifyBtn) {
        verifyBtn.disabled = false;
        verifyBtn.textContent = "I've sent the money";
      }
    }
  }

  async function handleDonationSubmit(e) {
    e.preventDefault();
    clearErrors();

    const rawAmount = amtInput.value.replace(/,/g, '').trim();
    const amount = Number(rawAmount);
    const name = nameInput.value.trim();
    const comment = commentInput.value.trim();

    if (!Number.isFinite(amount) || amount < 100) {
      showFormError('Minimum donation is ₦100.');
      amtInput.focus();
      return;
    }

    submitBtn.disabled = true;
    const originalText = submitBtn.textContent;
    submitBtn.textContent = activeChannel === 'bank_transfer'
      ? 'Generating account...'
      : 'Opening checkout...';

    try {
      if (activeChannel === 'bank_transfer') {
        const res = await fetch('/donate/transfer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount, name, comment }),
        });
        const data = await res.json();
        if (!res.ok) {
          showFormError(data.error || 'Could not generate transfer account.');
          return;
        }

        if (data.fallbackInline) {
          if (typeof PaystackPop === 'undefined' || !publicKey) {
            showFormError('Bank transfer is temporarily busy. Please try Card / USSD.');
            return;
          }
          activeDonationAmount = amount;
          const handler = PaystackPop.setup({
            key: publicKey,
            email: data.email,
            amount: data.amountKobo,
            ref: data.reference,
            channels: ['bank_transfer'],
            callback: function () {
              showStep('success');
              checkDonationStatus(data.reference, false);
            },
            onClose: function () {
              submitBtn.disabled = false;
              submitBtn.textContent = originalText;
            },
          });
          handler.openIframe();
          return;
        }

        activeTransferRef = data.reference;
        activeDonationAmount = data.amount;
        document.getElementById('tx-bank-name').textContent = data.bankTransfer.bankName;
        document.getElementById('tx-account-number').textContent = data.bankTransfer.accountNumber;
        document.getElementById('tx-account-name').textContent = data.bankTransfer.accountName;
        document.getElementById('tx-amount').textContent = formatNaira(data.amount);
        setTransferStatus('', 'Single-use transfer account');

        showStep('transfer');
        startCountdown(data.expiresAt);
        pollIntervalId = setInterval(() => checkDonationStatus(activeTransferRef, false), 8000);
      } else {
        if (typeof PaystackPop === 'undefined' || !publicKey) {
          showFormError('Card checkout is currently unavailable. Please use Bank Transfer.');
          return;
        }

        const res = await fetch('/donate/initialize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount, name, comment }),
        });
        const data = await res.json();
        if (!res.ok) {
          showFormError(data.error || 'Could not start checkout.');
          return;
        }

        activeDonationAmount = amount;
        const handler = PaystackPop.setup({
          key: publicKey,
          email: data.email,
          amount: data.amountKobo,
          ref: data.reference,
          channels: ['card', 'ussd', 'qr'],
          callback: function () {
            showStep('success');
            checkDonationStatus(data.reference, false);
          },
          onClose: function () {
            submitBtn.disabled = false;
            submitBtn.textContent = originalText;
          },
        });
        handler.openIframe();
      }
    } catch (_err) {
      showFormError('Network error. Please check your connection and try again.');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = originalText;
    }
  }

  if (typeof io !== 'undefined') {
    const socket = io();
    socket.on('new_donation', (data) => {
      updateMeter(data.totalRaised, data.totalCount);
      prependDonationToFeed(data);
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    hydrateTimestamps();

    document.querySelectorAll('[data-open-modal]').forEach((btn) => {
      btn.addEventListener('click', openModal);
    });

    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', closeModal);
    });

    document.querySelectorAll('[data-open-share]').forEach((btn) => {
      btn.addEventListener('click', openShareModal);
    });

    document.querySelectorAll('[data-close-share]').forEach((btn) => {
      btn.addEventListener('click', closeShareModal);
    });

    if (shareModal) {
      shareModal.addEventListener('click', (e) => {
        if (e.target === shareModal) closeShareModal();
      });
    }

    document.querySelectorAll('[data-expand-donations]').forEach((btn) => {
      btn.addEventListener('click', () => {
        fetchInlineDonations(true);
      });
    });

    if (loadMoreDonationsBtn) {
      loadMoreDonationsBtn.addEventListener('click', () => {
        fetchInlineDonations(false);
      });
    }

    if (collapseDonationsBtn) {
      collapseDonationsBtn.addEventListener('click', collapseInlineDonations);
    }

    const igBtn = document.getElementById('share-instagram');
    if (igBtn) {
      igBtn.addEventListener('click', async () => {
        const text = "Support the Ramadan Relief Fund by Abu Hayyan: " + shareUrl;
        try {
          await navigator.clipboard.writeText(text);
          if (shareFeedbackEl) shareFeedbackEl.textContent = 'Link copied — paste it in your Instagram story or bio.';
        } catch (_err) {
          if (shareFeedbackEl) shareFeedbackEl.textContent = 'Copy the link below to share on Instagram.';
        }
      });
    }

    const copyShareBtn = document.getElementById('btn-copy-share-link');
    if (copyShareBtn) {
      copyShareBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(shareUrl);
          copyShareBtn.textContent = 'Copied';
          if (shareFeedbackEl) shareFeedbackEl.textContent = 'Campaign link copied.';
          setTimeout(() => {
            copyShareBtn.textContent = 'Copy link';
          }, 1800);
        } catch (_err) {
          copyShareBtn.textContent = 'Select & Copy';
        }
      });
    }

    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (modal.classList.contains('is-open')) closeModal();
        if (shareModal && shareModal.classList.contains('is-open')) closeShareModal();
      }
    });

    document.querySelectorAll('.channel-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchChannel(btn.getAttribute('data-channel'));
      });
    });

    document.querySelectorAll('.btn-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-amount');
        amtInput.value = val;
        document.querySelectorAll('.btn-preset').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
      });
    });

    amtInput.addEventListener('input', () => {
      document.querySelectorAll('.btn-preset').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-amount') === amtInput.value.trim());
      });
    });

    document.getElementById('donation-form').addEventListener('submit', handleDonationSubmit);

    document.getElementById('btn-copy-account').addEventListener('click', async () => {
      const acct = document.getElementById('tx-account-number').textContent.trim();
      const copyBtn = document.getElementById('btn-copy-account');
      if (!acct) return;
      try {
        await navigator.clipboard.writeText(acct);
        copyBtn.textContent = 'Copied';
        setTimeout(() => {
          copyBtn.textContent = 'Copy';
        }, 1800);
      } catch (_err) {
        copyBtn.textContent = 'Select & Copy';
      }
    });

    document.getElementById('btn-verify-transfer').addEventListener('click', () => {
      checkDonationStatus(activeTransferRef, true);
    });

    document.getElementById('btn-back-to-form').addEventListener('click', () => {
      clearTimers();
      clearErrors();
      showStep('form');
    });
  });
})();
