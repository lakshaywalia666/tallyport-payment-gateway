<?php
// Plugin Name: Tallyport Direct Payments
// Description: Hosted INR checkout and signed payment notifications.
// Version: 0.3.0
defined('ABSPATH') || exit;
add_action('plugins_loaded', function () {
    if (!class_exists('WC_Payment_Gateway')) return;
    class WC_Tallyport extends WC_Payment_Gateway {
        public function __construct() {
            $this->id = 'tallyport';
            $this->method_title = 'Tallyport';
            $this->has_fields = false;
            $this->form_fields = [
                'enabled' => ['title'=>'Enable Tallyport','type'=>'checkbox','default'=>'no'],
                'title' => ['title'=>'Checkout title','type'=>'text','default'=>'UPI or bank transfer'],
                'origin' => ['title'=>'Tallyport HTTPS origin','type'=>'text'],
                'key' => ['title'=>'Website API key','type'=>'password'],
                'secret' => ['title'=>'Webhook signing secret','type'=>'password'],
            ];
            $this->init_settings();
            $this->title = $this->get_option('title');
            $this->enabled = $this->get_option('enabled');
            add_action('woocommerce_update_options_payment_gateways_'.$this->id, [$this,'process_admin_options']);
        }
        private function api($path, $body = null) {
            $origin = rtrim($this->get_option('origin'), '/');
            if (wp_parse_url($origin,PHP_URL_SCHEME) !== 'https') return null;
            $args = ['timeout'=>12,'redirection'=>0,'headers'=>['Authorization'=>'Bearer '.$this->get_option('key'),'Content-Type'=>'application/json']];
            if ($body !== null) { $args['method']='POST'; $args['body']=wp_json_encode($body); }
            $response = wp_safe_remote_request($origin.$path,$args);
            if (is_wp_error($response) || wp_remote_retrieve_response_code($response)!==200) return null;
            return json_decode(wp_remote_retrieve_body($response),true);
        }
        public function process_payment($order_id) {
            $order=wc_get_order($order_id);
            if (!$order || $order->get_currency()!=='INR') {wc_add_notice('Tallyport requires an INR order.','error');return ['result'=>'failure'];}
            $row=$this->api('/v1/orders',['reference'=>'wc-'.$order_id,'amount'=>(int)round((float)$order->get_total()*100),'currency'=>'INR','title'=>'Order '.$order->get_order_number()]);
            if (empty($row['checkout_url']) || !empty($row['sandbox']) || empty($row['id'])) {wc_add_notice('Live checkout is unavailable. Contact the store.','error');return ['result'=>'failure'];}
            $order->update_meta_data('_tallyport_order',$row['id']); $order->save();
            return ['result'=>'success','redirect'=>$row['checkout_url']];
        }
        public function receive($request) {
            $timestamp=$request->get_header('tallyport-timestamp');
            $secret=$this->get_option('secret');
            if (!$secret || abs(time()-(int)$timestamp)>300 || !hash_equals(hash_hmac('sha256',$timestamp.'.'.$request->get_body(),$secret),$request->get_header('tallyport-signature') ?: '')) return new WP_Error('signature','Invalid signature',['status'=>403]);
            $event=$request->get_json_params();
            $events=['payment.confirmed','payment.reversed','refund.updated','dispute.updated','payment.failed','payment.expired','payment.cancelled'];
            if (!in_array($event['type'] ?? '',$events,true) || !empty($event['sandbox'])) return ['received'=>true];
            $id=$event['order']['id'] ?? '';
            if (!preg_match('/^[a-f0-9]{48}$/D',$id)) return new WP_Error('order','Invalid ID',['status'=>400]);
            global $wpdb;
            $lock='tallyport_'.substr(hash('sha256',$id),0,48);
            if ((int)$wpdb->get_var($wpdb->prepare('SELECT GET_LOCK(%s, 3)',$lock))!==1) return new WP_Error('busy','Retry delivery',['status'=>503]);
            try { return $this->sync_order($id); }
            finally { $wpdb->get_var($wpdb->prepare('SELECT RELEASE_LOCK(%s)',$lock)); }
        }
        private function sync_order($id) {
            $row=$this->api('/v1/orders/'.$id);
            if (!$row) return new WP_Error('retry','Unable to verify order',['status'=>503]);
            if (!preg_match('/^wc-(\d+)$/D',$row['reference'],$match)) return new WP_Error('ref','Unknown order',['status'=>409]);
            $order=wc_get_order((int)$match[1]);
            if (!$order || ($row['id'] ?? '')!==$id || $order->get_meta('_tallyport_order')!==$id || $row['currency']!==$order->get_currency() || $row['amount']!==(int)round((float)$order->get_total()*100) || !empty($row['sandbox'])) return new WP_Error('order','Order mismatch',['status'=>409]);
            $refund=(int)($row['refunded_amount'] ?? 0);
            $disputes=$row['disputes'] ?? [];
            if ($row['status']==='reversed' || $refund>0 || $disputes) {
                $marker=hash('sha256',wp_json_encode([$row['status'],$refund,$disputes]));
                if ($order->get_meta('_tallyport_review')!==$marker) {
                    $note=sprintf('Tallyport review required. Payment %s. Refunded INR %s. Disputes: %d.', $row['status'],number_format($refund/100,2,'.',''),count($disputes));
                    $order->update_meta_data('_tallyport_review',$marker);
                    if ($order->has_status(['pending','processing'])) $order->update_status('on-hold',$note);
                    else $order->add_order_note($note);
                    $order->save();
                }
            } elseif ($row['status']==='paid' && $order->has_status(['pending','on-hold','failed','cancelled']) && !$order->is_paid() && !$order->get_meta('_tallyport_review')) {
                $order->payment_complete($id);
            } elseif (in_array($row['status'],['failed','expired','cancelled'],true) && $order->has_status('pending')) {
                $order->update_status($row['status']==='failed'?'failed':'cancelled','Tallyport verified the checkout status.');
            }
            return ['received'=>true];
        }
    }
    add_filter('woocommerce_payment_gateways',function($gateways){$gateways[]='WC_Tallyport';return $gateways;});
    add_action('rest_api_init',function(){register_rest_route('tallyport/v1','/events',['methods'=>'POST','permission_callback'=>'__return_true','callback'=>function($request){return (new WC_Tallyport())->receive($request);}]);});
});

add_action('woocommerce_blocks_loaded',function(){
    if (!class_exists('\Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType')) return;
    class Tallyport_Block_Payment extends \Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType {
        protected $name='tallyport';
        public function initialize(){ $this->settings=get_option('woocommerce_tallyport_settings',[]); }
        public function is_active(){ return is_file(__DIR__.'/tallyport-block.js') && $this->get_setting('enabled','no')==='yes' && get_woocommerce_currency()==='INR'; }
        public function get_payment_method_data(){ return ['title'=>$this->get_setting('title','UPI or bank transfer')]; }
        public function get_payment_method_script_handles(){
            wp_register_script('tallyport-checkout-block',plugins_url('tallyport-block.js',__FILE__),['wc-blocks-registry','wc-settings','wp-element'],'0.3.0',true);
            return ['tallyport-checkout-block'];
        }
    }
    add_action('woocommerce_blocks_payment_method_type_registration',function($registry){$registry->register(new Tallyport_Block_Payment());});
});
